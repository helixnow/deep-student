import { afterEach, expect, it, vi } from 'vitest';
import type { TestHost } from '../../../kernel/testing.ts';
import cloudConfigCommands from '../../../platform/errors/cloud-config-commands.ts';
import { resolveOsDirs } from '../../../platform/paths/index.ts';
import { createSecretsService } from '../../../platform/secrets/index.ts';
import { registerCloudCredentialCommands } from '../../../platform/secrets/cloud-commands.ts';
import { CLOUD_CONFIG_SSOT_SETTING_KEY, serializeSafeCloudStorageConfig, parseSafeCloudStorageConfig } from '../src/cloud-config.ts';
import { createBackupHost } from './helpers.ts';

const hosts: TestHost[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const host of hosts.splice(0)) await host.dispose();
});

const config = { provider: 'webdav', webdav: { endpoint: 'https://dav.example.test', username: 'student' } };
const first = { webdavPassword: 'first login', encryptionPassword: 'first archive' };
const second = { webdavPassword: 'second login', encryptionPassword: 'second archive' };

async function setup() {
  const os = process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux';
  const secretsService = createSecretsService({
    os: resolveOsDirs(os, process.env), keystore: null,
    log: { target: 'cloud-publication', error() {}, warn() {}, info() {}, debug() {}, trace() {} },
  });
  const { host, settings } = await createBackupHost({ secretsService });
  hosts.push(host);
  await host.install(cloudConfigCommands);
  registerCloudCredentialCommands(host.ctx);
  const store = secretsService.openStore(host.app.dataDir);
  const { generation } = await host.invoke<{ generation: number }>('cloud_config_publish', {
    config, credentials: first, expected: {},
  });
  const expected = { config, generation };
  const status = () => host.invoke<{ generation: number }>('secure_get_cloud_credentials', { includeGeneration: true });
  return { host, settings, store, status, expected };
}

it.each(['publish', 'recreate', 'legacy save', 'legacy delete', 'disable'])(
  'refuses an old confirmation on the same account after %s',
  async change => {
    const { host, store, expected, status } = await setup();
    expect((await status()).generation).toBe(expected.generation);
    if (change === 'recreate') await host.invoke('cloud_config_ssot_clear', { expected });
    if (change === 'recreate' || change === 'publish') {
      await host.invoke('cloud_config_publish', { config, credentials: second, expected: change === 'publish' ? expected : {} });
    } else if (change === 'legacy save') {
      await host.invoke('secure_save_cloud_credentials', { credentials: second });
    } else if (change === 'legacy delete') {
      await host.invoke('secure_delete_cloud_credentials');
    } else {
      const next = await host.invoke('secure_clear_cloud_encryption_password', { expected });
      expect(next).toMatchObject({ generation: (await status()).generation, encryptionPasswordConfigured: false });
    }
    const current = await status();
    expect(current.generation).toBeGreaterThan(expected.generation);
    for (const [command, args] of [
      ['cloud_config_publish', { expected, config, credentials: first }],
      ['cloud_config_ssot_save', { expected, config: { ...config, root: 'old' } }],
      ['secure_clear_cloud_encryption_password', { expected }],
      ['cloud_config_ssot_clear', { expected }],
    ] as const) {
      await expect(host.invoke(command, args)).rejects.toMatchObject({ code: 'E_CLOUD_CONFIG_TARGET_CHANGED' });
    }
    await expect(status()).resolves.toStrictEqual(current);
    await expect(store.getCloudCredentials()).resolves.toEqual(change === 'legacy delete' ? null
      : change === 'disable' ? { webdavPassword: first.webdavPassword } : second);
    await expect(host.invoke('cloud_config_ssot_get')).resolves.toMatchObject({ config });
  },
);

it('keeps an unbound legacy key available for restore without using it for a new account', async () => {
  const { host, settings, store, status } = await setup();
  settings.delete(CLOUD_CONFIG_SSOT_SETTING_KEY);
  const before = await status();
  const expected = { generation: before.generation };
  for (const [cmd, args] of [
    ['cloud_config_ssot_save', { config, expected }],
    ['cloud_config_publish', { config, credentials: { webdavPassword: second.webdavPassword }, expected }],
  ] as const) {
    await expect(host.invoke(cmd, args)).rejects.toMatchObject({ code: 'E_CLOUD_ENCRYPTION_ACCOUNT_REQUIRED' });
    expect(await status()).toStrictEqual(before);
    expect(await store.getCloudCredentials()).toEqual(first);
    expect(await host.invoke('cloud_config_ssot_get')).toMatchObject({ configured: false });
  }
  await host.invoke('cloud_config_publish', { config, credentials: second, expected });
  expect(await store.getCloudCredentials()).toEqual(second);
  await host.invoke('cloud_config_publish', { config: { ...config, root: 'another' }, credentials: {} });
  expect(await store.getCloudCredentials()).toEqual(second);
});

it('can explicitly disable an unbound key before connecting a new account', async () => {
  const { host, settings, store, status } = await setup();
  settings.delete(CLOUD_CONFIG_SSOT_SETTING_KEY);
  const expected = { generation: (await status()).generation };
  await host.invoke('secure_clear_cloud_encryption_password', { expected });
  const credentials = { webdavPassword: second.webdavPassword };
  await host.invoke('cloud_config_publish', { config, credentials, expected: { generation: (await status()).generation } });
  expect(await store.getCloudCredentials()).toEqual(credentials);
});

it.each(['before', 'after'] as const)('resumes a clear interrupted %s address removal without reusing an orphaned key', async phase => {
  const { host, store, settings, expected, status } = await setup();
  const previousConfig = settings.get(CLOUD_CONFIG_SSOT_SETTING_KEY)!;
  await store.writeStagedCloudCredentials({}, true, { replace: true, publication: { previousConfig, nextConfig: null } });
  if (phase === 'after') settings.delete(CLOUD_CONFIG_SSOT_SETTING_KEY);
  expect(await status()).toMatchObject({ encryptionPasswordConfigured: phase === 'before' });
  expect(await store.getStagedCloudCredentialsRecord()).toBeNull();
  expect(await store.getCloudCredentials()).toEqual(phase === 'before' ? first : null);
  if (phase === 'after') {
    await host.invoke('cloud_config_publish', { config, credentials: { webdavPassword: second.webdavPassword }, expected: {} });
    expect(await store.getCloudCredentials()).toStrictEqual({ webdavPassword: second.webdavPassword });
    await expect(host.invoke('cloud_config_ssot_clear', { expected })).rejects.toMatchObject({ code: 'E_CLOUD_CONFIG_TARGET_CHANGED' });
  }
});

it('resumes a staged account only after the matching public address is durable', async () => {
  const { settings, status, store, expected } = await setup();
  const previousConfig = settings.get(CLOUD_CONFIG_SSOT_SETTING_KEY)!;
  const nextConfig = serializeSafeCloudStorageConfig(parseSafeCloudStorageConfig({ ...config, root: 'another' }));
  const publication = { previousConfig, nextConfig };
  await store.writeStagedCloudCredentials(second, false, { publication });
  expect((await status()).generation).toBe(expected.generation);
  expect(await store.getCloudCredentials()).toStrictEqual(first);
  expect(await store.getStagedCloudCredentialsRecord()).toBeNull();
  await store.writeStagedCloudCredentials(second, false, { publication });
  settings.set(CLOUD_CONFIG_SSOT_SETTING_KEY, nextConfig);
  expect((await status()).generation).toBe(expected.generation + 1);
  expect(await store.getCloudCredentials()).toStrictEqual(second);
  expect(await store.getStagedCloudCredentialsRecord()).toBeNull();
});

it.each(['before', 'after'])('recovers a password-only change interrupted %s the active credential write', async phase => {
  const { host, settings, store, expected, status } = await setup();
  const previousConfig = settings.get(CLOUD_CONFIG_SSOT_SETTING_KEY)!;
  const credentials = { encryptionPassword: second.encryptionPassword };
  const rotated = { ...first, ...credentials };
  await store.writeStagedCloudCredentials(credentials, false, {
    publication: { previousConfig, nextConfig: previousConfig },
  });
  // The store writes the active credentials before advancing the generation.
  if (phase === 'after') await store.saveCloudCredentials(rotated);
  expect(await store.cloudCredentialsActiveGeneration()).toBe(BigInt(expected.generation));
  expect((await status()).generation).toBe(phase === 'before' ? expected.generation : expected.generation + 1);
  expect(await store.getStagedCloudCredentialsRecord()).toBeNull();
  expect(await store.getCloudCredentials()).toStrictEqual(phase === 'before' ? first : rotated);
  expect(settings.get(CLOUD_CONFIG_SSOT_SETTING_KEY)).toBe(previousConfig);
  if (phase === 'before') await host.invoke('cloud_config_publish', { config, credentials, expected });
  expect((await status()).generation).toBe(expected.generation + 1);
  expect(await store.getCloudCredentials()).toStrictEqual(rotated);
});

it('requires explicit recovery for an old stage and expires that permission once it is resolved', async () => {
  const { host, status, store, expected } = await setup();
  await store.writeStagedCloudCredentials(second, false);
  const pending = { code: 'E_CLOUD_CONFIG_PUBLICATION_INCOMPLETE' };
  await expect(status()).rejects.toMatchObject(pending);
  await expect(host.invoke('secure_clear_cloud_encryption_password', { expected })).rejects.toMatchObject(pending);
  await expect(host.invoke('cloud_config_ssot_clear', { expected })).rejects.toMatchObject(pending);
  const recovery = { expected: { config, interrupted: true } };
  await expect(host.invoke('cloud_config_ssot_clear', recovery)).resolves.toEqual({ configured: false });
  expect(await store.getCloudCredentials()).toBeNull();
  expect(await store.getStagedCloudCredentialsRecord()).toBeNull();
  await host.invoke('cloud_config_publish', { config, credentials: second });
  await expect(host.invoke('cloud_config_ssot_clear', recovery)).rejects.toMatchObject({ code: 'E_CLOUD_CONFIG_TARGET_CHANGED' });
  expect(await store.getCloudCredentials()).toStrictEqual(second);
});

it.each(['same', 'new'])('cleans a leftover stage after committing to the %s directory without advancing again', async root => {
  const { host, store, status, expected } = await setup();
  vi.spyOn(host.ctx.secrets, 'openStore').mockReturnValue(store);
  vi.spyOn(store, 'deleteSecret').mockRejectedValueOnce(new Error('simulated cleanup failure'));
  const next = root === 'same' ? config : { ...config, root };
  await expect(host.invoke('cloud_config_publish', { config: next, credentials: second })).resolves.toMatchObject({ config: next });
  expect(await store.getStagedCloudCredentialsRecord()).not.toBeNull();
  expect((await status()).generation).toBe(expected.generation + 1);
  expect(await store.getStagedCloudCredentialsRecord()).toBeNull();
  expect(await store.getCloudCredentials()).toStrictEqual(second);
  await expect(host.invoke('cloud_config_ssot_get')).resolves.toMatchObject({ config: next });
});

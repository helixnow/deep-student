import { afterEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { createPaths } from '../../../platform/paths/index.ts';
import { createSecretsService } from '../../../platform/secrets/index.ts';
import { backupCryptoKeys } from '../src/backup-manager.ts';
import { newManifest } from '../src/manifest.ts';
import { CLOUD_CONFIG_SSOT_SETTING_KEY, localCloudBindingForRestore } from '../src/cloud-config.ts';
import { sanitizeSnapshotSettings } from '../repository/backup-settings.ts';
import { Connection } from '../../../platform/storage/connection.ts';
import { PROFILES } from '../../../platform/storage/profiles.ts';
import { publishRestoreKeysAndCommitCutover } from '../src/restore-commands.ts';

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

it.each([false, true])('restores real backed-up encrypted credentials (cutover failure: %s)', async failCutover => {
  const root = mkdtempSync(join(tmpdir(), 'dstu-crypto-credentials-'));
  directories.push(root);
  const source = join(root, 'source');
  const target = join(root, 'target');
  const archive = join(root, 'archive');
  for (const directory of [source, target, archive]) mkdirSync(directory);
  const env = { HOME: join(root, 'home'), XDG_DATA_HOME: join(root, 'data'),
    XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: join(root, 'cache') };
  const paths = createPaths({ dataDir: root, env, platform: 'linux' });
  const log = { target: 'crypto-restore-test', info() {}, warn() {}, error() {}, debug() {}, trace() {} };
  const secrets = createSecretsService({ os: paths.os, env, keystore: null, log });
  const context = (dataDir: string) => ({ app: { dataDir }, secrets, logger: () => log }) as unknown as Context;
  await secrets.openStore(source).saveSecret('backup_probe', 'archived credential');
  await secrets.openStore(target).saveSecret('backup_probe', 'original credential');
  const manifest = newManifest('0.0.0-test');
  expect(backupCryptoKeys(context(source), archive, manifest)).toBe(2);
  const archivedSeed = readFileSync(join(archive, 'crypto', '.secure', '.key_seed'));
  const openStore = secrets.openStore.bind(secrets);
  vi.spyOn(secrets, 'openStore').mockImplementation((dataDir, options) => {
    const store = openStore(dataDir, options);
    const getSecret = store.getSecret.bind(store);
    store.getSecret = async key => {
      const value = await getSecret(key);
      // 平台种子迁移可在读取时改写文件；模拟有效的字节变化，不替换真实解密。
      if (value !== null) {
        const seedPath = join(dataDir, '.secure', '.key_seed');
        writeFileSync(seedPath, `${readFileSync(seedPath, 'utf8')}\n`);
      }
      return value;
    };
    return store;
  });

  let cutoverCalled = false;
  const restore = publishRestoreKeysAndCommitCutover(context(target), manifest, archive, 'slotB', () => {
    cutoverCalled = true;
    if (failCutover) throw new Error('injected cutover failure');
  });
  if (failCutover) await expect(restore).rejects.toThrow('已恢复旧密钥');
  else await expect(restore).resolves.toBe(2);
  expect(cutoverCalled).toBe(true);
  expect(await secrets.openStore(target).getSecret('backup_probe'))
    .toBe(failCutover ? 'original credential' : 'archived credential');
  expect(existsSync(join(archive, '.secure'))).toBe(false);
  expect(readFileSync(join(archive, 'crypto', '.secure', '.key_seed'))).toEqual(archivedSeed);
  expect(existsSync(secrets.publication.journalPath(target))).toBe(false);
});


it.each(['configured', 'no-config', 'incomplete', 'wrong-provider', 'rotated', 'publishing', 'cutover-failure'] as const)(
  'restores other services while preventing source cloud takeover (%s)', async scenario => {
    const root = mkdtempSync(join(tmpdir(), 'dstu-restore-local-cloud-'));
    directories.push(root);
    const source = join(root, 'source');
    const target = join(root, 'target');
    const archive = join(root, 'archive');
    for (const directory of [source, target, archive]) mkdirSync(directory);
    const env = { HOME: join(root, 'home'), XDG_DATA_HOME: join(root, 'data'),
      XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: join(root, 'cache') };
    const paths = createPaths({ dataDir: root, env, platform: 'linux' });
    const log = { target: 'restore-local-cloud-test', info() {}, warn() {}, error() {}, debug() {}, trace() {} };
    const secrets = createSecretsService({ os: paths.os, env, keystore: null, log });
    const config = (device: string) => JSON.stringify({
      provider: 'webdav', root: device, webdav: { endpoint: 'https://example.test/dav', username: device },
    });
    const context = (dataDir: string) => ({
      app: { dataDir }, secrets, logger: () => log,
      settings: { get: (key: string) => key !== CLOUD_CONFIG_SSOT_SETTING_KEY || scenario === 'no-config'
        ? null : config('local-device') },
    }) as unknown as Context;
    const incoming = secrets.openStore(source);
    await incoming.saveSecret('backup_probe', 'archived credential');
    const generation = await incoming.writeStagedCloudCredentials({ webdavPassword: 'synthetic-source' }, false);
    await incoming.commitStagedCloudCredentials(generation);
    await incoming.writeStagedCloudCredentials({ webdavPassword: 'synthetic-pending' }, false);
    const targetStore = secrets.openStore(target);
    await targetStore.saveSecret('backup_probe', 'original credential');
    if (scenario !== 'no-config' && scenario !== 'incomplete') {
      const generation = await targetStore.writeStagedCloudCredentials(scenario === 'wrong-provider'
        ? { s3SecretAccessKey: 'synthetic-s3' } : { webdavPassword: 'synthetic-target' }, false);
      await targetStore.commitStagedCloudCredentials(generation);
    }
    const originalSeed = readFileSync(join(target, '.secure', '.key_seed'));
    const manifest = newManifest('0.0.0-test');
    backupCryptoKeys(context(source), archive, manifest);
    if (scenario === 'publishing') await targetStore.writeStagedCloudCredentials({ webdavPassword: 'pending' }, false);
    const binding = await localCloudBindingForRestore(context(target));
    const paired = scenario === 'configured' || scenario === 'cutover-failure' || scenario === 'rotated';
    expect(binding !== null).toBe(paired);
    const candidate = new Connection(join(target, 'candidate.db'), { label: 'target-settings', profile: PROFILES.plain });
    try {
      candidate.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
      candidate.run("INSERT INTO settings VALUES (?, ?, datetime('now'))", [CLOUD_CONFIG_SSOT_SETTING_KEY, config('source-device')]);
      expect(sanitizeSnapshotSettings(candidate, {
        portable: false, pausedBackupConfig: null, localCloudConfig: binding?.config ?? null,
      })).toBe(true);
      const saved = candidate.pluck<string>('SELECT value FROM settings WHERE key = ?', [CLOUD_CONFIG_SSOT_SETTING_KEY]);
      if (paired) expect(JSON.parse(saved!)).toMatchObject({ root: 'local-device', webdav: { username: 'local-device' } });
      else expect(saved).toBeUndefined();
    } finally { candidate.close(); }
    if (scenario === 'rotated') {
      const changed = await targetStore.writeStagedCloudCredentials({ webdavPassword: 'rotated' }, false);
      await targetStore.commitStagedCloudCredentials(changed);
    }
    const restore = publishRestoreKeysAndCommitCutover(context(target), manifest, archive, 'slotB', () => {
      if (scenario === 'cutover-failure') throw new Error('injected cutover failure');
    }, binding);
    if (scenario === 'publishing' || scenario === 'rotated') {
      await expect(restore).rejects.toThrow('本机云凭据');
      const unchanged = secrets.openStore(target);
      expect(await unchanged.getSecret('backup_probe')).toBe('original credential');
      expect(await unchanged.getCloudCredentials()).toEqual({
        webdavPassword: scenario === 'rotated' ? 'rotated' : 'synthetic-target',
      });
      expect(await unchanged.cloudCredentialsActiveGeneration()).toBe(scenario === 'rotated' ? 2n : 1n);
      return;
    }
    if (scenario === 'cutover-failure') await expect(restore).rejects.toThrow('已恢复旧密钥');
    else await restore;
    const current = secrets.openStore(target);
    expect(await current.getSecret('backup_probe')).toBe(scenario === 'cutover-failure' ? 'original credential' : 'archived credential');
    expect(await current.getSecret('cloud_storage_credentials_staged')).toBeNull();
    if (paired) {
      expect(await current.getCloudCredentials()).toEqual({ webdavPassword: 'synthetic-target' });
      expect(await current.cloudCredentialsActiveGeneration()).toBe(1n);
      expect(readFileSync(join(target, '.secure', '.key_seed'))).toEqual(originalSeed);
    } else {
      expect(await current.getCloudCredentials()).toBeNull();
      expect(await current.cloudCredentialsActiveGeneration()).toBe(0n);
    }
    expect(await incoming.getCloudCredentials()).toEqual({ webdavPassword: 'synthetic-source' });
  },
);

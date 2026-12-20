import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

import {
  checkConnection,
  pendingCloudConfigForReview,
  clearCloudConfigSsot,
  clearEncryptionPassword,
  classifyEndpointNetworkContext,
  CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY,
  CLOUD_STORAGE_LEGACY_STORAGE_KEY,
  CLOUD_STORAGE_SSOT_MIGRATED_STORAGE_KEY,
  fromSafeCloudStorageConfig,
  isPublicHttpEndpoint,
  loadStoredCloudStorageConfigSafe,
  requiresInsecureTransportOptIn,
  resolveCloudStorageConfig,
  toRuntimeCloudStorageConfig,
  toSafeCloudStorageConfig,
  type CloudStorageConfig,
  type SafeCloudStorageConfig,
} from '../cloudStorageApi';

class MemoryStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

describe('cloud storage backend SSOT DTO', () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it('strips WebDAV and encryption credentials', () => {
    const config: CloudStorageConfig = {
      provider: 'webdav',
      webdav: { endpoint: 'https://dav.example.test', username: 'student', password: 'secret' },
      s3: {
        endpoint: 'https://s3.example.test',
        bucket: 'ignored',
        accessKeyId: 'ignored',
        secretAccessKey: 'ignored',
      },
      root: 'deep-student-sync',
      encryptionPassword: 'encryption-secret',
    };

    expect(toSafeCloudStorageConfig(config)).toEqual({
      provider: 'webdav',
      webdav: { endpoint: 'https://dav.example.test', username: 'student' },
      root: 'deep-student-sync',
    });
    expect(JSON.stringify(toSafeCloudStorageConfig(config))).not.toMatch(/password|secret|s3/i);
  });

  it('keeps only non-secret S3 connection fields', () => {
    const safe = toSafeCloudStorageConfig({
      provider: 's3',
      s3: {
        endpoint: 'https://s3.example.test',
        bucket: 'coursework',
        accessKeyId: 'public-id',
        secretAccessKey: 'secret',
        region: 'cn-test-1',
        pathStyle: true,
      },
      encryptionPassword: 'secret',
    });

    expect(safe).toEqual({
      provider: 's3',
      s3: {
        endpoint: 'https://s3.example.test',
        bucket: 'coursework',
        accessKeyId: 'public-id',
        region: 'cn-test-1',
        pathStyle: true,
      },
    });
    expect(JSON.stringify(safe)).not.toMatch(/secretAccessKey|encryptionPassword/);
  });

  it('rejects a selected provider without its config block', () => {
    expect(() => toSafeCloudStorageConfig({ provider: 'ftp' })).toThrow('Missing FTP');
    expect(() => toSafeCloudStorageConfig({ provider: 'webdav' })).toThrow(
      i18next.t('backend_errors:cloud_storage.missing_webdav_config'),
    );
    expect(() => toSafeCloudStorageConfig({ provider: 's3' })).toThrow(
      i18next.t('backend_errors:cloud_storage.missing_s3_config'),
    );
  });

  it('never lets localStorage overwrite an existing backend config', async () => {
    const storage = new MemoryStorage();
    storage.setItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY, JSON.stringify({
      provider: 'webdav',
      webdav: {
        endpoint: 'https://stale-local.example.test',
        username: 'stale',
        password: 'local-leaked-secret',
      },
    }));
    invokeMock.mockResolvedValueOnce({
      configured: true,
      provider: 'webdav',
      config: {
        provider: 'webdav',
        webdav: {
          endpoint: 'https://backend.example.test',
          username: 'backend',
        },
      },
    });

    const resolved = await resolveCloudStorageConfig(storage);

    expect(resolved).toEqual({
      provider: 'webdav',
      webdav: {
        endpoint: 'https://backend.example.test',
        username: 'backend',
        password: '',
      },
      root: undefined,
      allowInsecure: false,
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('cloud_config_ssot_get');
    expect(storage.getItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY)).not.toContain('local-leaked-secret');
    expect(storage.getItem(CLOUD_STORAGE_SSOT_MIGRATED_STORAGE_KEY)).toBe('1');
  });

  it('migrates local config only after an explicit backend miss', async () => {
    const storage = new MemoryStorage();
    storage.setItem(CLOUD_STORAGE_LEGACY_STORAGE_KEY, JSON.stringify({
      provider: 'ftp',
      ftp: {
        host: 'localhost',
        port: 2121,
        username: 'student',
        password: 'ftp-migration-secret',
        useTls: false,
      },
      root: 'coursework',
      encryptionPassword: 'encryption-migration-secret',
    }));
    invokeMock
      .mockResolvedValueOnce({ configured: false })
      .mockResolvedValueOnce({
        ok: true,
        generation: 1,
        provider: 'ftp',
        root: 'coursework',
        config: {
          provider: 'ftp',
          ftp: {
            host: 'localhost',
            port: 2121,
            username: 'student',
            useTls: false,
          },
          root: 'coursework',
        },
      });

    await resolveCloudStorageConfig(storage);

    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
      'cloud_config_ssot_get',
      'cloud_config_publish',
    ]);
    expect(invokeMock.mock.calls[1][1]).toEqual({
      config: {
        provider: 'ftp', root: 'coursework',
        ftp: { host: 'localhost', port: 2121, username: 'student', useTls: false },
      },
      expected: {},
      credentials: {
        webdavPassword: undefined,
        s3SecretAccessKey: undefined,
        ftpPassword: 'ftp-migration-secret',
        encryptionPassword: 'encryption-migration-secret',
      },
      // 迁移携带的是 v0.9.44 存量口令：必须按存量口令提交，
      // 否则短口令会让整个云配置解析失败。
      encryptionPasswordIsPreexisting: true,
    });
    expect(JSON.stringify(invokeMock.mock.calls[1][1].config)).not.toMatch(
      /ftp-migration-secret|encryption-migration-secret|password/i,
    );
    expect(storage.getItem(CLOUD_STORAGE_LEGACY_STORAGE_KEY)).toBeNull();
    expect(storage.getItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY)).not.toMatch(
      /ftp-migration-secret|encryption-migration-secret|password/i,
    );
    expect(storage.getItem(CLOUD_STORAGE_SSOT_MIGRATED_STORAGE_KEY)).toBe('1');
  });

  it('migrates a v0.9.44 short encryption password as a preexisting credential', async () => {
    const storage = new MemoryStorage();
    storage.setItem(CLOUD_STORAGE_LEGACY_STORAGE_KEY, JSON.stringify({
      provider: 'webdav',
      webdav: {
        endpoint: 'https://dav.example.test',
        username: 'student',
        password: 'webdav-secret',
      },
      root: 'coursework',
      // v0.9.44 从不限制口令长度；6 位存量口令必须原样迁入安全存储。
      encryptionPassword: 'short6',
    }));
    invokeMock
      .mockResolvedValueOnce({ configured: false })
      .mockResolvedValueOnce({
        ok: true,
        generation: 1,
        provider: 'webdav',
        root: 'coursework',
        config: {
          provider: 'webdav',
          webdav: { endpoint: 'https://dav.example.test', username: 'student' },
          root: 'coursework',
        },
      });

    await expect(resolveCloudStorageConfig(storage)).resolves.not.toBeNull();

    const [command, payload] = invokeMock.mock.calls[1];
    expect(command).toBe('cloud_config_publish');
    expect(payload.expected).toEqual({});
    expect(payload.credentials.encryptionPassword).toBe('short6');
    expect(payload.encryptionPasswordIsPreexisting).toBe(true);
    expect(storage.getItem(CLOUD_STORAGE_SSOT_MIGRATED_STORAGE_KEY)).toBe('1');
  });

  it('keeps legacy inputs intact when service validation rejects a one-time migration', async () => {
    const storage = new MemoryStorage();
    const original = JSON.stringify({
      provider: 'webdav', webdav: { username: 'a', endpoint: 'https://first.example.test', password: 'original' },
    });
    storage.setItem(CLOUD_STORAGE_LEGACY_STORAGE_KEY, original);
    invokeMock.mockResolvedValueOnce({ configured: false }).mockRejectedValueOnce({ code: 'E_CLOUD_CONFIG_INVALID' });
    await expect(resolveCloudStorageConfig(storage)).rejects.toEqual({ code: 'E_CLOUD_CONFIG_INVALID' });
    expect(storage.getItem(CLOUD_STORAGE_LEGACY_STORAGE_KEY)).toBe(original);
    expect(storage.getItem(CLOUD_STORAGE_SSOT_MIGRATED_STORAGE_KEY)).toBeNull();
    expect(invokeMock.mock.calls.map(([name]) => name)).toEqual(['cloud_config_ssot_get', 'cloud_config_publish']);
  });

  it('uses the newer published account if another window wins the migration race', async () => {
    const storage = new MemoryStorage();
    storage.setItem(CLOUD_STORAGE_LEGACY_STORAGE_KEY, JSON.stringify({
      provider: 'webdav', webdav: { endpoint: 'https://stale.example.test', username: 'a', password: 'old-key' },
    }));
    const current = { provider: 'webdav', webdav: { endpoint: 'https://current.example.test', username: 'b' } };
    invokeMock.mockResolvedValueOnce({ configured: false })
      .mockRejectedValueOnce({ code: 'E_CLOUD_CONFIG_TARGET_CHANGED' })
      .mockResolvedValueOnce({ configured: true, config: current });
    await expect(resolveCloudStorageConfig(storage)).resolves.toMatchObject(current);
    expect(JSON.parse(storage.getItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY)!)).toEqual(current);
    expect(invokeMock.mock.calls.map(([name]) => name)).toEqual([
      'cloud_config_ssot_get', 'cloud_config_publish', 'cloud_config_ssot_get',
    ]);
  });

  it('does not resurrect a stale cache after a completed SSOT migration', async () => {
    const storage = new MemoryStorage();
    storage.setItem(CLOUD_STORAGE_SSOT_MIGRATED_STORAGE_KEY, '1');
    storage.setItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY, JSON.stringify({
      provider: 'webdav',
      webdav: {
        endpoint: 'https://stale.example.test',
        username: 'stale',
      },
    }));
    storage.setItem(CLOUD_STORAGE_LEGACY_STORAGE_KEY, JSON.stringify({
      provider: 'webdav',
      webdav: {
        endpoint: 'https://legacy.example.test',
        username: 'legacy',
        password: 'must-not-be-remigrated',
      },
    }));
    invokeMock.mockResolvedValueOnce({ configured: false });

    await expect(resolveCloudStorageConfig(storage)).resolves.toBeNull();

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(storage.getItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY)).toBeNull();
    expect(storage.getItem(CLOUD_STORAGE_LEGACY_STORAGE_KEY)).toBeNull();
  });

  it('strips secrets from routine IPC payloads', async () => {
    invokeMock.mockResolvedValueOnce(true);

    await checkConnection({
      provider: 'webdav',
      webdav: {
        endpoint: 'https://dav.example.test',
        username: 'student',
        password: 'must-not-cross-routine-ipc',
      },
      encryptionPassword: 'must-not-cross-routine-ipc-either',
      allowInsecure: true,
    });

    const payload = invokeMock.mock.calls[0][1];
    expect(payload.config.webdav.password).toBe('');
    expect(JSON.stringify(payload)).not.toContain('must-not-cross-routine-ipc');
    expect(payload.config.encryptionPassword).toBeUndefined();
    expect(payload.config.allowInsecure).toBeUndefined();
  });

  it('never serializes the backend-only insecure transport capability', () => {
    const runtime = toRuntimeCloudStorageConfig({
      provider: 'ftp',
      ftp: {
        host: 'ftp.example.test',
        port: 21,
        username: 'student',
        password: 'secret',
        useTls: false,
      },
      allowInsecure: true,
    });

    expect(runtime.ftp?.password).toBe('');
    expect(runtime.allowInsecure).toBeUndefined();
    expect(JSON.stringify(runtime)).not.toContain('secret');
  });

  // Rust `SafeCloudStorageConfig` (deny_unknown_fields) only knows `allow_insecure`;
  // the Tauri frontend sent `allowInsecure`, so LAN/public HTTP WebDAV and
  // non-TLS FTP could never be saved and the flag always read back as false.
  it('RF-W09-cloud-config-allow-insecure-wire-key: the wire DTO carries allow_insecure, never allowInsecure', () => {
    const webdav = toSafeCloudStorageConfig({
      provider: 'webdav',
      webdav: { endpoint: 'http://192.168.1.10/dav', username: 'u', password: '' },
      allowInsecure: true,
    });
    expect(webdav).toEqual({
      provider: 'webdav',
      webdav: { endpoint: 'http://192.168.1.10/dav', username: 'u' },
      allow_insecure: true,
    });
    expect(webdav).not.toHaveProperty('allowInsecure');

    const ftp = toSafeCloudStorageConfig({
      provider: 'ftp',
      ftp: { host: 'nas.local', port: 21, username: 'u', password: 'p', useTls: false },
      root: 'ds',
      allowInsecure: true,
    });
    expect(ftp).toEqual({
      provider: 'ftp',
      ftp: { host: 'nas.local', port: 21, username: 'u', useTls: false },
      root: 'ds',
      allow_insecure: true,
    });
    expect(ftp).not.toHaveProperty('allowInsecure');

    expect(toSafeCloudStorageConfig({
      provider: 'webdav',
      webdav: { endpoint: 'https://dav.example.test', username: 'u', password: '' },
      allowInsecure: false,
    })).not.toHaveProperty('allow_insecure');
  });

  it('RF-W09-cloud-config-allow-insecure-wire-key: reads allow_insecure back from the backend DTO', () => {
    const webdav: SafeCloudStorageConfig = {
      provider: 'webdav',
      webdav: { endpoint: 'http://192.168.1.10/dav', username: 'u' },
      allow_insecure: true,
    };
    expect(fromSafeCloudStorageConfig(webdav).allowInsecure).toBe(true);
    const ftp: SafeCloudStorageConfig = {
      provider: 'ftp',
      ftp: { host: 'nas.local', port: 21, username: 'u', useTls: false },
      allow_insecure: true,
    };
    expect(fromSafeCloudStorageConfig(ftp).allowInsecure).toBe(true);
    expect(fromSafeCloudStorageConfig({
      provider: 'webdav',
      webdav: { endpoint: 'https://dav.example.test', username: 'u' },
    }).allowInsecure).toBe(false);
  });

  it('RF-W09-cloud-config-allow-insecure-wire-key: resolve keeps the backend opt-in', async () => {
    invokeMock.mockResolvedValueOnce({
      configured: true,
      provider: 'webdav',
      config: {
        provider: 'webdav',
        webdav: { endpoint: 'http://192.168.1.10/dav', username: 'u' },
        allow_insecure: true,
      },
    });

    const resolved = await resolveCloudStorageConfig(new MemoryStorage());

    expect(resolved?.allowInsecure).toBe(true);
  });

  it('previews only public fields without rewriting uncommitted v2 credentials', () => {
    const before = JSON.stringify({
      provider: 'webdav', webdav: { endpoint: 'https://dav.example.test', username: 'abc', password: 'legacy-pass' },
      encryptionPassword: 'legacy-archive',
    });
    localStorage.setItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY, before);
    try {
      const preview = loadStoredCloudStorageConfigSafe();
      expect(preview?.webdav?.username).toBe('abc');
      expect(JSON.stringify(preview)).not.toContain('legacy-');
      expect(pendingCloudConfigForReview()).toEqual(preview);
      expect(localStorage.getItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY)).toBe(before);
    } finally {
      localStorage.removeItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY);
    }
  });

  it('sends only public fields and the displayed generation when confirming a destructive action', async () => {
    const config: CloudStorageConfig = {
      provider: 'webdav', webdav: { endpoint: 'https://dav.example.test', username: 'abc', password: 'hide-me' },
      encryptionPassword: 'hide-this-too',
    };
    await clearCloudConfigSsot({ config, generation: 7 });
    await clearEncryptionPassword({ config, generation: 7 });
    for (const command of ['cloud_config_ssot_clear', 'secure_clear_cloud_encryption_password']) {
      expect(invokeMock).toHaveBeenCalledWith(command, { expected: { config: toSafeCloudStorageConfig(config), generation: 7 } });
    }
    expect(JSON.stringify(invokeMock.mock.calls)).not.toContain('hide-');
  });

  it('RF-W09-cloud-config-allow-insecure-wire-key: a cached config is read in either spelling and rewritten with the backend allow_insecure only', () => {
    const stored = (value: Record<string, unknown>) => {
      localStorage.setItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY, JSON.stringify(value));
      return loadStoredCloudStorageConfigSafe();
    };
    try {
      // Written by the old toSafeCloudStorageConfig + writeSafeCloudConfigCache.
      expect(stored({
        provider: 'webdav',
        webdav: { endpoint: 'http://192.168.1.10/dav', username: 'u' },
        allowInsecure: true,
      })?.allowInsecure).toBe(true);
      const rewritten = JSON.parse(localStorage.getItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY)!);
      expect(rewritten).toMatchObject({ allow_insecure: true });
      expect(rewritten).not.toHaveProperty('allowInsecure');

      // Written by CloudStorageSection after publish (the backend DTO as-is).
      expect(stored({
        provider: 'ftp',
        ftp: { host: 'nas.local', port: 21, username: 'u', useTls: false },
        allow_insecure: true,
      })?.allowInsecure).toBe(true);
    } finally {
      localStorage.removeItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY);
    }
  });

  it('RF-W09-cloud-config-allow-insecure-wire-key: one-time migration forwards the stored opt-in as allow_insecure', async () => {
    for (const flag of [{ allowInsecure: true }, { allow_insecure: true }]) {
      invokeMock.mockReset();
      const storage = new MemoryStorage();
      storage.setItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY, JSON.stringify({
        provider: 'webdav',
        webdav: { endpoint: 'http://192.168.1.10/dav', username: 'u' },
        ...flag,
      }));
      invokeMock
        .mockResolvedValueOnce({ configured: false })
        .mockResolvedValueOnce({
          configured: true,
          provider: 'webdav',
          config: {
            provider: 'webdav',
            webdav: { endpoint: 'http://192.168.1.10/dav', username: 'u' },
            allow_insecure: true,
          },
        });

      const resolved = await resolveCloudStorageConfig(storage);

      expect(invokeMock.mock.calls[1]).toEqual(['cloud_config_ssot_save', {
        expected: {},
        config: {
          provider: 'webdav',
          webdav: { endpoint: 'http://192.168.1.10/dav', username: 'u' },
          allow_insecure: true,
        },
      }]);
      expect(resolved?.allowInsecure).toBe(true);
    }
  });

  it('distinguishes loopback HTTP from public HTTP', () => {
    expect(isPublicHttpEndpoint('http://dav.example.test')).toBe(true);
    expect(isPublicHttpEndpoint('http://localhost:8080')).toBe(false);
    expect(isPublicHttpEndpoint('http://127.42.0.1:9000')).toBe(false);
    expect(isPublicHttpEndpoint('http://[::1]:8080')).toBe(false);
    expect(isPublicHttpEndpoint('https://dav.example.test')).toBe(false);
  });

  it('BUG-6: round-trips allow_insecure for LAN HTTP S3 and classifies endpoint network context', () => {
    const lanS3: CloudStorageConfig = {
      provider: 's3',
      s3: {
        endpoint: 'http://192.168.1.10:9000',
        bucket: 'study-sync',
        accessKeyId: 'minioadmin',
        secretAccessKey: 'secret',
        pathStyle: true,
      },
      allowInsecure: true,
    };
    expect(requiresInsecureTransportOptIn(lanS3)).toBe(true);
    expect(
      requiresInsecureTransportOptIn({
        ...lanS3,
        s3: { ...lanS3.s3!, endpoint: 'http://127.0.0.1:9000' },
      }),
    ).toBe(false);
    expect(
      requiresInsecureTransportOptIn({
        ...lanS3,
        s3: { ...lanS3.s3!, endpoint: 'https://s3.example.com' },
      }),
    ).toBe(false);

    const safe = toSafeCloudStorageConfig(lanS3);
    expect(safe.allow_insecure).toBe(true);
    const roundTripped = fromSafeCloudStorageConfig(safe);
    expect(roundTripped.allowInsecure).toBe(true);
    expect(roundTripped.s3?.secretAccessKey).toBe('');

    expect(classifyEndpointNetworkContext('http://192.168.1.10:9000', 'https:')).toMatchObject({
      host: '192.168.1.10',
      isLoopback: false,
      isPrivateLan: true,
      isHttpUnderHttps: true,
    });
    expect(classifyEndpointNetworkContext('http://10.0.0.8:9000', 'http:')).toMatchObject({
      host: '10.0.0.8',
      isLoopback: false,
      isPrivateLan: true,
      isHttpUnderHttps: false,
    });
    expect(classifyEndpointNetworkContext('http://127.0.0.1:9000', 'http:')).toMatchObject({
      host: '127.0.0.1',
      isLoopback: true,
      isPrivateLan: false,
      isHttpUnderHttps: false,
    });
    expect(classifyEndpointNetworkContext('https://s3.example.com', 'https:')).toMatchObject({
      host: 's3.example.com',
      isLoopback: false,
      isPrivateLan: false,
      isHttpUnderHttps: false,
    });
  });
});

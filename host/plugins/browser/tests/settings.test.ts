import { afterEach, describe, expect, it } from 'vitest';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import {
  desktopSecurityStatus,
  registerPublicSettingsCommands,
} from '../../../platform/settings/public-commands.ts';
import {
  ensurePublicSettingKey,
  ensurePublicSettingPrefix,
} from '../../../platform/settings/public-key-policy.ts';
import { definePlugin } from '../../../kernel/api.ts';
import browser from '../index.ts';

const hosts: TestHost[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.dispose(); });

async function setup() {
  const values = new Map<string, string>();
  const calls: unknown[] = [];
  const settings = {
    get: (key: string) => values.get(key) ?? null,
    saveSecret: async (key: string, value: string) => { calls.push(['saveSecret', key, value]); values.set(key, value); },
    getSecret: async (key: string) => { calls.push(['getSecret', key]); return values.get(key) ?? null; },
    deleteSecret: async (key: string) => { calls.push(['deleteSecret', key]); return values.delete(key); },
    listByPrefix: (prefix: string) => [...values].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value, updatedAt: '2026-11-03T00:00:00+00:00' })),
    deleteByPrefix: (prefix: string) => { let count = 0; for (const key of values.keys()) if (key.startsWith(prefix)) { values.delete(key); count++; } return count; },
  };
  const testSettingsCommands = definePlugin({
    meta: {
      id: 'test.settings.commands',
      commands: [
        'save_setting', 'get_setting', 'delete_setting',
        'get_settings_by_prefix', 'delete_settings_by_prefix',
        'get_security_status', 'detect_tool_conflicts', 'get_tools_namespace_config',
        'get_feature_flags', 'update_feature_flag', 'is_feature_enabled',
      ],
    },
    apply(ctx) {
      registerPublicSettingsCommands({
        ctx,
        settings: settings as never,
        getSecurityStatus: desktopSecurityStatus,
        onSettingSaved: (key, value) => {
          if (key === 'desktop.workbenchBrowserNetworkMode') {
            (ctx.reflect.get('browser', false) as { syncNetworkModeValue?: (v: string) => void } | undefined)
              ?.syncNetworkModeValue?.(value);
          }
        },
      });
    },
  });
  const host = await createTestHost({
    plugins: [testSettingsCommands, browser],
    provide: {
      log: { logger: () => undefined },
      storage: { pathOf: () => '', database: () => { throw new Error('storage not used'); } },
      featureFlags: {
        load: () => { throw new Error('feature flags are not read by setting commands'); },
        save: () => undefined,
      },
      settings,
    },
  });
  hosts.push(host);
  return { host, values, calls };
}

describe('web_search.rs::internal_setting_boundary_tests (converged to platform/settings)', () => {
  it('blocks_internal_oauth_and_unapproved_keys_from_generic_ipc', async () => {
    expect(() => ensurePublicSettingKey('internal.oauth.openai_codex.session')).toThrow();
    expect(() => ensurePublicSettingKey('arbitrary.unlisted.key')).toThrow();
    for (const prefix of ['internal.oauth.', 'internal.', 'auth.', 'secrets.', '', 'arbitrary.']) {
      expect(() => ensurePublicSettingPrefix(prefix)).toThrow();
    }
    const { host, calls } = await setup();
    for (const command of ['get_setting', 'save_setting', 'delete_setting']) {
      await expect(host.invoke(command, { key: 'internal.oauth.openai_codex.session', value: 'secret' })).rejects.toEqual({
        error_type: 'Configuration', message: '该设置键属于后端内部凭据，不能通过通用设置接口访问', details: null,
      });
    }
    for (const command of ['get_settings_by_prefix', 'delete_settings_by_prefix']) {
      await expect(host.invoke(command, { prefix: '' })).rejects.toEqual({
        error_type: 'Configuration', message: '该设置前缀可能包含后端内部凭据，不能通过通用设置接口访问', details: null,
      });
    }
    expect(calls).toEqual([]);
  });

  it('leaves_allowlisted_public_settings_available', async () => {
    expect(() => ensurePublicSettingKey('web_search.default_engine')).not.toThrow();
    expect(() => ensurePublicSettingPrefix('mcp.tools.')).not.toThrow();
    const { host, calls } = await setup();
    expect(await host.invoke('get_setting', { key: 'web_search.default_engine' })).toBeNull();
    expect(await host.invoke('save_setting', { key: 'mcp.tools.x', value: 'value' })).toBe(true);
    expect(await host.invoke('get_setting', { key: 'mcp.tools.x' })).toBe('value');
    expect(await host.invoke('get_settings_by_prefix', { prefix: 'mcp.tools.' })).toEqual([['mcp.tools.x', 'value', '2026-11-03T00:00:00+00:00']]);
    expect(await host.invoke('delete_settings_by_prefix', { prefix: 'mcp.tools.' })).toBe(1);
    expect(await host.invoke('delete_setting', { key: 'mcp.tools.x' })).toBe(false);
    expect(calls).toContainEqual(['saveSecret', 'mcp.tools.x', 'value']);
  });

  it('preserves AppError database mapping and swallowing read errors only in config commands', async () => {
    const failingSettings = {
      get() { throw new Error('read failed'); },
      async getSecret() { throw new Error('secure failed'); },
    };
    const testSettingsCommands = definePlugin({
      meta: {
        id: 'test.settings.failing',
        commands: [
          'save_setting', 'get_setting', 'delete_setting',
          'get_settings_by_prefix', 'delete_settings_by_prefix',
          'get_security_status', 'detect_tool_conflicts', 'get_tools_namespace_config',
          'get_feature_flags', 'update_feature_flag', 'is_feature_enabled',
        ],
      },
      apply(ctx) {
        registerPublicSettingsCommands({
          ctx,
          settings: failingSettings as never,
          getSecurityStatus: desktopSecurityStatus,
        });
      },
    });
    const host = await createTestHost({
      plugins: [testSettingsCommands, browser],
      provide: {
        log: { logger: () => undefined },
        storage: { pathOf: () => '', database: () => { throw new Error('storage not used'); } },
        featureFlags: {
          load: () => { throw new Error('feature flags are not read by setting commands'); },
          save: () => undefined,
        },
        settings: failingSettings,
      },
    });
    hosts.push(host);
    await expect(host.invoke('get_setting', { key: 'theme' })).rejects.toEqual({ error_type: 'Database', message: '读取设置失败: secure failed', details: null });
    expect(await host.invoke('get_tools_namespace_config')).toMatchObject({ namespace_prefix: null, conflict_resolution: 'use_local' });
  });

  it('returns Rust fixed security state and disabled backend conflict list', async () => {
    const { host } = await setup();
    expect(await host.invoke('detect_tool_conflicts')).toEqual([]);
    const status = await host.invoke('get_security_status') as { warnings: string[] };
    expect(status).toMatchObject({ keychain_available: false, migration_completed: true, sensitive_keys_count: 0, last_migration_time: null });
    expect(status.warnings).toEqual(['钥匙串功能已彻底禁用以避免密码弹窗，敏感数据使用加密数据库存储']);
  });

  it('filters sensitive keys out of get_settings_by_prefix and refuses to delete them via delete_settings_by_prefix', async () => {
    const { host, values, calls } = await setup();
    values.set('plugin.ilinkbot.credentials', 'secret-cred');
    values.set('plugin.ilinkbot.enabled', 'true');
    values.set('deepseek.api_key', 'sk-deepseek-secret');
    values.set('deepseek.base_url', 'https://api.deepseek.com');
    values.set('ocr.api_key', 'sk-ocr-secret');
    values.set('ocr.provider', 'local');
    values.set('connectors.notion.api_key', 'notion-secret');
    values.set('connectors.notion.enabled', 'true');

    expect(await host.invoke('get_settings_by_prefix', { prefix: 'plugin.ilinkbot.' })).toEqual([
      ['plugin.ilinkbot.enabled', 'true', '2026-11-03T00:00:00+00:00'],
    ]);
    expect(await host.invoke('get_settings_by_prefix', { prefix: 'deepseek.' })).toEqual([
      ['deepseek.base_url', 'https://api.deepseek.com', '2026-11-03T00:00:00+00:00'],
    ]);
    expect(await host.invoke('get_settings_by_prefix', { prefix: 'ocr.' })).toEqual([
      ['ocr.provider', 'local', '2026-11-03T00:00:00+00:00'],
    ]);
    expect(await host.invoke('get_settings_by_prefix', { prefix: 'connectors.notion.' })).toEqual([
      ['connectors.notion.enabled', 'true', '2026-11-03T00:00:00+00:00'],
    ]);

    expect(await host.invoke('delete_settings_by_prefix', { prefix: 'plugin.ilinkbot.' })).toBe(1);
    expect(await host.invoke('delete_settings_by_prefix', { prefix: 'deepseek.' })).toBe(1);
    expect(await host.invoke('delete_settings_by_prefix', { prefix: 'ocr.' })).toBe(1);
    expect(await host.invoke('delete_settings_by_prefix', { prefix: 'connectors.notion.' })).toBe(1);

    // Sensitive keys must remain intact and never be passed to deleteSecret.
    expect(values.get('plugin.ilinkbot.credentials')).toBe('secret-cred');
    expect(values.get('deepseek.api_key')).toBe('sk-deepseek-secret');
    expect(values.get('ocr.api_key')).toBe('sk-ocr-secret');
    expect(values.get('connectors.notion.api_key')).toBe('notion-secret');
    expect(values.has('plugin.ilinkbot.enabled')).toBe(false);
    expect(values.has('deepseek.base_url')).toBe(false);
    expect(values.has('ocr.provider')).toBe(false);
    expect(values.has('connectors.notion.enabled')).toBe(false);
    expect(calls).toEqual([
      ['deleteSecret', 'plugin.ilinkbot.enabled'],
      ['deleteSecret', 'deepseek.base_url'],
      ['deleteSecret', 'ocr.provider'],
      ['deleteSecret', 'connectors.notion.enabled'],
    ]);
  });
});

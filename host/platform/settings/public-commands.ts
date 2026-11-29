/**
 * Shared public settings, security status, namespace config, and feature flag IPC commands
 * owned by `dstu.platform.settings` across Desktop (`index.ts`) and Mobile (`mobile.ts`).
 */
import type { Context } from '@deepseek-ai/cordis';
import { CommandError } from '../../kernel/core.ts';
import {
  AppError,
  assertNonEmptyString,
  assertString,
  validateCommandArgs,
} from '../errors/api.ts';
import type { FeatureFlagsService } from '../storage/api.ts';
import type { SettingsStore } from './api.ts';
import { createFeatureFlagCommands } from './feature-flag-commands.ts';
import { ensurePublicSettingKey, ensurePublicSettingPrefix, isAllowedPublicSettingKey } from './public-key-policy.ts';

export const SHARED_SETTINGS_COMMANDS = [
  'save_setting',
  'get_setting',
  'delete_setting',
  'get_settings_by_prefix',
  'delete_settings_by_prefix',
  'get_security_status',
  'detect_tool_conflicts',
  'get_tools_namespace_config',
  'get_feature_flags',
  'update_feature_flag',
  'is_feature_enabled',
] as const;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function readSettingOrNone(settings: Pick<SettingsStore, 'get'>, key: string): string | null {
  try {
    return settings.get(key);
  } catch (_err) {
    return null;
  }
}

export function desktopSecurityStatus() {
  return {
    keychain_available: false,
    migration_completed: true,
    sensitive_keys_count: 0,
    last_migration_time: null,
    warnings: ['钥匙串功能已彻底禁用以避免密码弹窗，敏感数据使用加密数据库存储'],
    sensitive_key_patterns: ['web_search.api_key.*', 'web_search.searxng.api_key', 'api_configs', 'mcp.transport.*'],
    timestamp: new Date().toISOString().replace(/\.000Z$/, 'Z').replace('Z', '+00:00'),
  };
}

export function toolsNamespaceConfig(settings: Pick<SettingsStore, 'get'>) {
  return {
    namespace_prefix: readSettingOrNone(settings, 'mcp.tools.namespace_prefix'),
    conflict_resolution: readSettingOrNone(settings, 'mcp.tools.conflict_resolution') ?? 'use_local',
    available_resolutions: [
      { value: 'use_local', label: '优先使用本地工具' },
      { value: 'use_mcp', label: '优先使用MCP工具' },
      { value: 'use_namespace', label: '使用命名空间前缀' },
    ],
    config_keys: {
      namespace_prefix: 'mcp.tools.namespace_prefix',
      conflict_resolution: 'mcp.tools.conflict_resolution',
    },
  };
}

export interface RegisterPublicSettingsCommandsOptions {
  ctx: Context;
  settings: SettingsStore;
  getSecurityStatus: () => unknown;
  onSettingSaved?: (key: string, value: string) => void;
}

export function registerPublicSettingsCommands(options: RegisterPublicSettingsCommandsOptions): void {
  const { ctx, settings, getSecurityStatus, onSettingSaved } = options;

  ctx.commands.register<{ key: string; value: string }>('save_setting', async (rawArgs) => {
    const { key, value } = validateCommandArgs('save_setting', rawArgs, (a) => ({
      key: assertNonEmptyString('save_setting', a.key, 'key'),
      value: assertString('save_setting', a.value, 'value'),
    }));
    ensurePublicSettingKey(key);
    try {
      await settings.saveSecret(key, value);
    } catch (e) {
      throw new CommandError(AppError.database(`保存设置失败: ${errorMessage(e)}`));
    }
    onSettingSaved?.(key, value);
    return true;
  });

  ctx.commands.register<{ key: string }>('get_setting', async (rawArgs) => {
    const { key } = validateCommandArgs('get_setting', rawArgs, (a) => ({
      key: assertNonEmptyString('get_setting', a.key, 'key'),
    }));
    ensurePublicSettingKey(key);
    try {
      return await settings.getSecret(key);
    } catch (e) {
      throw new CommandError(AppError.database(`读取设置失败: ${errorMessage(e)}`));
    }
  });

  ctx.commands.register<{ key: string }>('delete_setting', async (rawArgs) => {
    const { key } = validateCommandArgs('delete_setting', rawArgs, (a) => ({
      key: assertNonEmptyString('delete_setting', a.key, 'key'),
    }));
    ensurePublicSettingKey(key);
    try {
      return await settings.deleteSecret(key);
    } catch (e) {
      throw new CommandError(AppError.database(`删除设置失败: ${errorMessage(e)}`));
    }
  });

  ctx.commands.register<{ prefix: string }>('get_settings_by_prefix', (rawArgs) => {
    const { prefix } = validateCommandArgs('get_settings_by_prefix', rawArgs, (a) => ({
      prefix: assertString('get_settings_by_prefix', a.prefix, 'prefix'),
    }));
    ensurePublicSettingPrefix(prefix);
    try {
      return settings
        .listByPrefix(prefix)
        .filter((row) => isAllowedPublicSettingKey(row.key))
        .map((row) => [row.key, row.value, row.updatedAt]);
    } catch (e) {
      throw new CommandError(AppError.database(`按前缀查询设置失败: ${errorMessage(e)}`));
    }
  });

  ctx.commands.register<{ prefix: string }>('delete_settings_by_prefix', async (rawArgs) => {
    const { prefix } = validateCommandArgs('delete_settings_by_prefix', rawArgs, (a) => ({
      prefix: assertString('delete_settings_by_prefix', a.prefix, 'prefix'),
    }));
    ensurePublicSettingPrefix(prefix);
    try {
      const allowedRows = settings.listByPrefix(prefix).filter((row) => isAllowedPublicSettingKey(row.key));
      let deleted = 0;
      for (const row of allowedRows) {
        if (await settings.deleteSecret(row.key)) {
          deleted += 1;
        }
      }
      return deleted;
    } catch (e) {
      throw new CommandError(AppError.database(`按前缀批量删除设置失败: ${errorMessage(e)}`));
    }
  });

  ctx.commands.register('get_security_status', () => getSecurityStatus());
  ctx.commands.register('detect_tool_conflicts', () => []);
  ctx.commands.register('get_tools_namespace_config', () => toolsNamespaceConfig(settings));

  const resolveFlagCommands = () => {
    const featureFlags = ctx.reflect.get('featureFlags', false) as Pick<FeatureFlagsService, 'load' | 'save'> | undefined;
    if (!featureFlags) {
      throw new CommandError(AppError.configuration('featureFlags 服务尚未就绪'));
    }
    return createFeatureFlagCommands({
      featureFlags,
      settings,
      appVersion: ctx.app.version,
      debug: ctx.app.debug,
    });
  };

  ctx.commands.register('get_feature_flags', () => resolveFlagCommands().getFeatureFlags());
  ctx.commands.register<{ featureName: string; action: string; value?: number | null }>(
    'update_feature_flag',
    (rawArgs) => {
      validateCommandArgs('update_feature_flag', rawArgs, (a) => {
        assertNonEmptyString('update_feature_flag', a.featureName, 'featureName');
        assertNonEmptyString('update_feature_flag', a.action, 'action');
      });
      return resolveFlagCommands().updateFeatureFlag(rawArgs);
    },
  );
  ctx.commands.register<{ featureName: string; userId?: string | null }>(
    'is_feature_enabled',
    (args) => resolveFlagCommands().isFeatureEnabled(args),
  );
}

/**
 * Shared public settings, security status, namespace config, and feature flag IPC commands
 * owned by `dstu.platform.settings` across Desktop (`index.ts`) and Mobile (`mobile.ts`).
 */
import type { Context } from '@deepseek-ai/cordis';
import { CommandError } from '../../kernel/core.ts';
import {
  AppError,
  assertNonEmptyString,
  assertPlainObject,
  assertString,
  invalidArgumentError,
  validateCommandArgs,
} from '../errors/api.ts';
import type { FeatureFlagsService } from '../storage/api.ts';
import { nowEpochNanos, parseFlexibleTimestamp, toRfc3339Opts } from '../time/index.ts';
import { listSettingRowsByPrefix, saveSettingRow } from './repository/settings.ts';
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

const STRATEGY_KEY = 'sync.merge_strategy';
const STRATEGIES = new Set(['keep_latest', 'keep_local', 'use_cloud', 'manual']);

function readSelection(value: string, raw: unknown) {
  if (!STRATEGIES.has(value)) throw invalidArgumentError('save_setting', '无效的同步策略');
  const selection = assertPlainObject('save_setting', raw, 'strategySelection');
  if (selection.intent !== 'select') throw invalidArgumentError('save_setting', '请重新选择同步策略');
  // Only an explicit null denotes a snapshot taken before the first save.
  if (selection.expected === null) return null;
  const expected = assertPlainObject('save_setting', selection.expected, 'strategySelection.expected');
  const previous = assertString('save_setting', expected.value, 'strategySelection.expected.value');
  const updatedAt = assertNonEmptyString('save_setting', expected.updatedAt, 'strategySelection.expected.updatedAt');
  const parsed = parseFlexibleTimestamp(updatedAt);
  if (!STRATEGIES.has(previous) || !parsed) throw invalidArgumentError('save_setting', '无效的同步策略版本');
  return { value: previous, updatedAt, epochNanos: parsed.epochNanos };
}

function saveStrategySelection(ctx: Context, value: string, raw: unknown): void {
  const expected = readSelection(value, raw);
  ctx.storage.database('mistakes').transaction((tx) => {
    const read = () => listSettingRowsByPrefix(tx, STRATEGY_KEY).find(row => row.key === STRATEGY_KEY);
    const current = read();
    if (expected === null ? current !== undefined
      : current?.value !== expected.value || current.updatedAt !== expected.updatedAt) {
      throw new CommandError(AppError.conflict('同步策略已更改，请核对后重新选择'));
    }

    // Even reselecting the same value supersedes requests from older views.
    // Advance from the persisted instant across restarts and clock changes.
    const now = nowEpochNanos();
    const next = expected && expected.epochNanos >= now ? expected.epochNanos + 1n : now;
    const stamp = toRfc3339Opts(next, 'Nanos');
    if (parseFlexibleTimestamp(stamp)?.epochNanos !== next) {
      throw new CommandError(AppError.database('无法生成新的同步策略版本'));
    }
    saveSettingRow(tx, STRATEGY_KEY, value, stamp, true);
    const saved = read();
    if (saved?.value !== value || saved.updatedAt !== stamp) {
      throw new CommandError(AppError.database('同步策略保存未生效'));
    }
  }, { behavior: 'immediate' });
}

export interface RegisterPublicSettingsCommandsOptions {
  ctx: Context;
  settings: SettingsStore;
  getSecurityStatus: () => unknown;
  onSettingSaved?: (key: string, value: string) => void;
}

export function registerPublicSettingsCommands(options: RegisterPublicSettingsCommandsOptions): void {
  const { ctx, settings, getSecurityStatus, onSettingSaved } = options;

  ctx.commands.register<{ key: string; value: string; strategySelection?: unknown }>('save_setting', async (rawArgs) => {
    const { key, value, strategySelection } = validateCommandArgs('save_setting', rawArgs, (a) => ({
      key: assertNonEmptyString('save_setting', a.key, 'key'),
      value: assertString('save_setting', a.value, 'value'),
      strategySelection: a.strategySelection,
    }));
    ensurePublicSettingKey(key);
    try {
      if (key === STRATEGY_KEY) saveStrategySelection(ctx, value, strategySelection);
      else await settings.saveSecret(key, value);
    } catch (e) {
      if (key === STRATEGY_KEY && e instanceof CommandError) throw e;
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
    if (key === STRATEGY_KEY) {
      throw new CommandError(AppError.validation('无法删除同步策略。要恢复默认值，请重新选择“保留最新”。'));
    }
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
        // Deleting this row would make old first-save requests valid again.
        if (row.key === STRATEGY_KEY) continue;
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

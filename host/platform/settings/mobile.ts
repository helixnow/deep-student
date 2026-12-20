/** Mobile entry (`mobile.json`): SQL repository, public key allowlist, and secret migration semantics shared with desktop. */
import { CommandError, definePlugin } from '../../kernel/core.ts';
import { AppError } from '../errors/api.ts';
import { registerUnsupportedCommands } from '../errors/unsupported-commands.ts';
import { dirname } from '../util/path.ts';
import type { PathsService } from '../paths/api.ts';
import { defaultRecoveryBackupDirPortable } from './backup-config-core.ts';
import { createSettingsService } from './index.ts';
import { getMobileSecurityStatus } from './mobile-security-status.ts';
import { registerPublicSettingsCommands, SHARED_SETTINGS_COMMANDS } from './public-commands.ts';

export default definePlugin({
  meta: {
    id: 'dstu.platform.settings',
    provides: ['settings'],
    platforms: ['mobile'],
    commands: [
      ...SHARED_SETTINGS_COMMANDS,
      'set_android_immersive_mode',
      'get_mcp_stdio_allow_unapproved',
      'set_mcp_stdio_allow_unapproved',
      'plugin_list',
      'get_default_backup_directory',
    ],
  },
  inject: ['storage', 'secrets', 'featureFlags'],
  apply(ctx) {
    const secureStore = () => ctx.secrets.openStore(dirname(ctx.storage.pathOf('mistakes')));
    const settings = createSettingsService({
      db: () => ctx.storage.database('mistakes'),
      secureStore,
      secrets: ctx.secrets,
      batchSecretLookup: true,
    });
    ctx.provide('settings', settings);

    registerPublicSettingsCommands({
      ctx,
      settings,
      getSecurityStatus: () => getMobileSecurityStatus(secureStore()),
    });

    ctx.commands.register('set_android_immersive_mode', () => {
      throw new CommandError(AppError.configuration('Immersive mode requires the Android app shell'));
    });
    ctx.commands.register('get_mcp_stdio_allow_unapproved', () => false);
    registerUnsupportedCommands(ctx, ['set_mcp_stdio_allow_unapproved'], () => 'mcp.stdio');
    ctx.commands.register('plugin_list', () => []);
    // Backup config and WebView settings live in `dstu.platform.storage` on mobile (OPFS files).
    ctx.commands.register('get_default_backup_directory', () => {
      const paths = ctx.reflect.get('paths', false) as PathsService | undefined;
      return paths?.recoveryBackupsDir ?? defaultRecoveryBackupDirPortable(paths?.appDataDir ?? ctx.app.dataDir);
    });
  },
});

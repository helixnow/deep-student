import type { Context } from '@deepseek-ai/cordis';
import { mobileAssetTypes, scanMobileAssets } from '../../platform/storage-mobile/backup.ts';
import { mobileRestoreActivationPath } from '../../platform/storage-mobile/restore-intent.ts';
import { MOBILE_MIGRATION_ORDER } from '../../platform/storage-mobile/migrations.ts';
import type { SyncService } from '../sync/api.ts';
import type { SyncSupportService } from '../sync-support/api.ts';
import { CommandError, definePlugin } from '../../kernel/api.ts';
import { isFileNotFound } from '../../platform/files/api.ts';
import { mobileLocalRuntime } from '../../platform/files/mobile-local-runtime.ts';
import { mobileOperations } from '../../platform/storage-mobile/operation-guard.ts';
import type { MobileStorageService } from '../../platform/storage-mobile/service.ts';
import { registerCloudConfigCommands } from '../../platform/errors/cloud-config-commands.ts';
import { cloudCredentialCommands, registerCloudCredentialCommands } from '../../platform/secrets/cloud-commands.ts';
import { ANDROID_CAPABILITIES } from '../sync-providers/portable.ts';
import type { SyncGovernance } from './api.ts';
import { createCloudConfigService, hydratePublishedCloudCommand, testConnectionDraft, type CloudConfigDraftArgs } from './src/cloud-config.ts';
import { createSyncCommandPorts } from './src/sync-ports.ts';
import { deviceSyncSettingsForRestore } from './src/portable-settings.ts';
import { parsePluginRestoreState, sanitizeSnapshotSettings } from './repository/backup-settings.ts';

/** Runs only after the reloaded worker has successfully migrated the newly installed slot.
 * An interrupted finalizer repeats the same rotation before any sync command is accepted. */
export async function finalizeMobileRestore(ctx: Context): Promise<void> {
  const marker = mobileRestoreActivationPath(ctx.storage.locations.baseDir);
  if (!ctx.storage.startupMigrationReport()?.success) return;
  // OPFS existence checks also return false for access errors. Only a missing
  // marker permits a normal startup without resetting the restored sync state.
  let raw: string;
  try { raw = await ctx.files.readText(marker, { maxBytes: 64 * 1024, invalidUtf8: 'error' }); }
  catch (error) {
    if (isFileNotFound(error)) return;
    throw error;
  }
  const intent = JSON.parse(raw);
  if (typeof intent?.id !== 'string' || !intent.id.trim()) throw new CommandError('恢复激活标记无效');
  const sync = ctx.get('sync') as SyncService | undefined;
  const support = ctx.get('syncSupport') as SyncSupportService | undefined;
  if (!sync || !support) throw new CommandError('同步服务尚未就绪，无法激活恢复的数据');
  // Device rotation clears local receipts. Recheck even when retrying a persisted identity pair.
  await sync.assertNoUnconfirmedUpload();
  if (intent.oldDeviceId === undefined && intent.newDeviceId === undefined) {
    intent.oldDeviceId = await ctx.paths.deviceId();
    intent.newDeviceId = ctx.paths.generateDeviceIdAfterRestore();
    await ctx.files.writeAtomic(marker, JSON.stringify(intent));
  }
  if (typeof intent.oldDeviceId !== 'string' || !intent.oldDeviceId.trim()
      || typeof intent.newDeviceId !== 'string' || !intent.newDeviceId.trim()
      || intent.oldDeviceId === intent.newDeviceId) throw new CommandError('恢复激活标记中的设备 ID 无效');
  for (const name of MOBILE_MIGRATION_ORDER) {
    ctx.storage.database(name).transaction(tx => {
      if (name === 'mistakes') {
        // Remove grants and upload intentions inherited from another device. Keep study
        // preferences and drafts, including drafts available only in the SQLite mirror.
        sanitizeSnapshotSettings(tx, {
          portable: false, pausedBackupConfig: null,
          localCloudConfig: typeof intent.destinationCloud === 'string' ? intent.destinationCloud : null,
          syncPreferences: deviceSyncSettingsForRestore(key => intent.destinationSync?.[key] ?? null),
          localPluginState: parsePluginRestoreState(intent.destinationPlugins),
        });
      }
      sync.resetSyncBaselineAfterRestore(tx);
    });
  }
  support.state.recordDeviceRotation(intent.oldDeviceId, intent.newDeviceId, 'backup_restore_activation');
  await ctx.paths.persistDeviceIdAfterRestore(intent.newDeviceId);
  await ctx.files.rm(marker);
}

export default definePlugin({
  meta: {
    id: 'dstu.mobile.cloud-config', platforms: ['mobile'], provides: ['cloudConfig', 'mobileSyncGovernance', 'governance'],
    commands: ['cloud_config_ssot_get', 'cloud_config_ssot_clear', 'cloud_config_ssot_save', 'cloud_config_publish', 'cloud_config_test_connection_draft', ...cloudCredentialCommands],
  },
  inject: ['settings', 'secrets', 'storage', 'syncProvider', 'files', 'paths'],
  apply(ctx) {
    // The ZIP picker can wait while credentials are being resolved. Keep
    // account changes blocked until an import finishes or is cancelled.
    const isRestoring = () => {
      const kind = mobileOperations.current?.kind;
      return kind === 'restore' || kind === 'zip_import' ||
        (kind === undefined && (ctx.storage as MobileStorageService).inMaintenance);
    };
    const deps = {
      settings: ctx.settings, secrets: ctx.secrets, dataDir: ctx.app.dataDir, capabilities: ANDROID_CAPABILITIES,
      isRestoring, warn: (message: string) => ctx.logger('backup').warn(message),
    };
    const ports = createSyncCommandPorts(ctx, mobileOperations);
    const governance: SyncGovernance = {
      async hydrateCloudConfig(config, expectedGeneration) {
        await mobileLocalRuntime(ctx).readyForSync();
        return hydratePublishedCloudCommand(ctx, config, deps, expectedGeneration);
      },
      tryAcquireOperation: kind => mobileOperations.tryAcquire(kind),
      async acquireOperation(kind, timeoutMs) {
        const permit = await mobileOperations.acquireWithTimeout(kind, timeoutMs);
        if (permit === 'timeout') throw new CommandError('等待备份、恢复或同步任务超时');
        return permit;
      },
      syncCommandPorts: () => ports,
    };
    ctx.storage.registerFinalizer('backup.mobile-restore-sync', () => finalizeMobileRestore(ctx));
    ctx.provide('governance', {
      getAssetTypes: mobileAssetTypes,
      scanAssets: types => scanMobileAssets(ctx.files, ctx.storage.locations.activeDir, types),
      acquireOperationGuard: governance.tryAcquireOperation,
      tryAcquireOperationGuard: governance.tryAcquireOperation,
      acquireOperation: governance.acquireOperation,
      syncCommandPorts: governance.syncCommandPorts,
    });
    ctx.reflect.provide('mobileSyncGovernance', governance);
    ctx.provide('cloudConfig', createCloudConfigService(deps));
    registerCloudConfigCommands(ctx);
    registerCloudCredentialCommands(ctx);
    ctx.commands.register<CloudConfigDraftArgs>('cloud_config_test_connection_draft', args => testConnectionDraft(ctx, args, { ...deps, provider: ctx.syncProvider }));
  },
});

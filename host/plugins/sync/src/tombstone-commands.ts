import { syncGovernance } from '../../backup/api.ts';
/** commands_sync.rs:4033-4133. Registered through the real L21/L20b owner ports. */
import { join } from '../../../platform/util/path.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import { CommandError } from '../../../kernel/api.ts';
import type { RuntimeCloudStorageConfig } from '../../sync-providers/api.ts';
import type { SyncContext } from './dependencies.ts';
import type { SyncGlobalLimiter, SyncMutationPermit } from './limiter-needs.ts';
import type { AsyncTombstoneWriter } from './tombstone-needs.ts';
import { enforceRecordUploadEncryptionPolicyForConfig } from './upload-policy.ts';
import { createPayloadCodec } from './payload.ts';
import { assetDeletionKey, assetSettings, markBlobDeleted, markAssetDeleted } from './file-deletions.ts';
import { retainedNoteAssetKeys } from './note-assets.ts';
import { fs } from './local-runtime.ts';
import { referencedBlobHashes } from '../repository/blob-file-refs.ts';
import { pendingPluginFiles } from '../repository/deletion-queues.ts';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
export function acquireTombstonePermit(limiter: SyncGlobalLimiter): SyncMutationPermit {
  const permit = limiter.tryAcquire();
  if (permit === null) throw new CommandError('[E_DG_TOMBSTONE_LIMITER_BUSY] 另一个数据治理任务（同步/备份/恢复/删除标记）正在进行中，请稍后再试。');
  return permit;
}
async function markDeletedCommand(
  ctx: SyncContext, limiter: SyncGlobalLimiter, tombstones: AsyncTombstoneWriter, config: RuntimeCloudStorageConfig,
  kind: 'blob' | 'asset', key: string, path: string | null, size: bigint | null, mobile = false,
): Promise<void> {
  const assets = kind === 'asset' ? assetSettings({
    mobile, appDataDir: ctx.paths.appDataDir ?? ctx.app.dataDir, settings: ctx.reflect.get('settings') as SettingsStore | undefined,
    canDeletePluginManifest: (marker: string) => {
      if (fs.existsSync(ctx.storage.pathOf('vfs'))
          && pendingPluginFiles(ctx.storage.database('vfs'), marker, id => !!assetDeletionKey(id))) {
        throw new CommandError('插件文件还有待同步的删除记录，请同步完成后再删除插件清单。');
      }
      return true;
    },
  }) : undefined;
  const canonical = assets ? assetDeletionKey(key, assets) : null;
  if (assets && !canonical) throw new CommandError('该资产不在当前同步范围内，未标记云端删除。');
  await syncGovernance(ctx).hydrateCloudConfig(config);
  const permit = acquireTombstonePermit(limiter);
  try {
    let storage;
    try { storage = await ctx.syncProvider.createStorage(config); }
    catch (error) { throw new CommandError(`创建云存储失败: ${message(error)}`); }
    const deviceId = await ctx.paths.deviceId();
    try {
      await enforceRecordUploadEncryptionPolicyForConfig(ctx.syncProvider, config, deviceId,
        { backup: ctx.secrets.backup, encryptionMemoryPath: join(ctx.app.dataDir, '.cloud-encrypted-roots.json') });
    } catch (error) { throw new CommandError(message(error)); }
    const codec = await createPayloadCodec(ctx.secrets.backup, config.encryptionPassword);
    try {
      const options = { deviceId, codec, tombstones, logger: ctx.logger('sync') };
      if (kind === 'blob') {
        if (fs.existsSync(ctx.storage.pathOf('vfs'))
          && referencedBlobHashes(ctx.storage.database('vfs'), [key.toLowerCase()]).size) {
          throw new Error('学习资料或历史记录仍在引用此附件，已保留原件。');
        }
        await markBlobDeleted(storage, key, path, size, options);
      } else {
        if (canonical?.startsWith('active/notes_assets/') && retainedNoteAssetKeys(ctx).has(canonical)) {
          throw new Error('笔记、历史版本或可撤销的操作仍在使用此附件，请先保留原件。');
        }
        await markAssetDeleted(storage, key, size, { ...options, ...assets });
      }
    } catch (error) { throw new CommandError(`标记${kind === 'blob' ? ' blob ' : '资产'}删除失败: ${message(error)}`); }
    finally { codec.dispose(); }
  } finally { permit.release(); }
}
export function markBlobDeletedCommand(ctx: SyncContext, limiter: SyncGlobalLimiter, tombstones: AsyncTombstoneWriter, config: RuntimeCloudStorageConfig, hash: string, path: string | null, size: bigint | null): Promise<void> {
  return markDeletedCommand(ctx, limiter, tombstones, config, 'blob', hash, path, size);
}
export function markAssetDeletedCommand(ctx: SyncContext, limiter: SyncGlobalLimiter, tombstones: AsyncTombstoneWriter, config: RuntimeCloudStorageConfig, key: string, size: bigint | null, mobile = false): Promise<void> {
  return markDeletedCommand(ctx, limiter, tombstones, config, 'asset', key, null, size, mobile);
}

import { syncGovernance } from '../../backup/api.ts';
/** commands_sync.rs:5813-5908; internal sizes stay exact until the D3 JSON-number boundary. */
import { CommandError } from '../../../kernel/api.ts';
import type { RuntimeCloudStorageConfig } from '../../sync-providers/api.ts';
import type { SyncContext } from './dependencies.ts';
import type { AsyncTombstoneReader, AsyncWorkspaceTombstones } from './tombstone-needs.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import { assertNotInMaintenance } from './cloud-runtime.ts';
import { createPayloadCodec } from './payload.ts';
import { collectUnsyncedItems } from './unsynced-items.ts';
import { retainedNoteAssetKeys } from './note-assets.ts';
import { inspectRecordRoot, type RecordRootState } from './record-root.ts';

export async function listUnsyncedItemsCommand(
  ctx: SyncContext, tombstones: AsyncTombstoneReader, config: RuntimeCloudStorageConfig,
  mobile = false, workspaceTombstones?: AsyncWorkspaceTombstones,
) {
  assertNotInMaintenance(ctx);
  await syncGovernance(ctx).hydrateCloudConfig(config);
  const activeDir = ctx.storage.locations.activeDir, appDataDir = ctx.paths.appDataDir ?? ctx.app.dataDir;
  const deviceId = await ctx.paths.deviceId();
  const codec = await createPayloadCodec(ctx.secrets.backup, config.encryptionPassword);
  try {
    let storage;
    try { storage = await ctx.syncProvider.createStorage(config); }
    catch (error) { throw new CommandError(`创建云存储失败: ${error instanceof Error ? error.message : String(error)}`); }
    const settings = ctx.reflect.get('settings') as SettingsStore | undefined;
    const report = await collectUnsyncedItems(storage, {
      activeDir, appDataDir, codec, encryptionEnabled: codec.encrypted, tombstones, mobile,
      includeSkills: settings?.get('sync.include_skills') !== 'false',
      includePlugins: settings?.get('sync.include_plugins') !== 'false',
      retainedNoteAssets: () => retainedNoteAssetKeys(ctx),
      workspace: workspaceTombstones ? { deviceId, codec, tombstones: workspaceTombstones, localStorage: ctx.storage } : undefined,
    });
    let recordRootState: RecordRootState;
    try { recordRootState = await inspectRecordRoot(storage, { deviceId, codec }); }
    catch (error) {
      ctx.logger('sync').warn(`[sync] 无法确定云端记录状态，暂停初始化入口: ${error instanceof Error ? error.message : String(error)}`);
      recordRootState = 'unknown';
    }
    return { ...report, recordRootState, items: report.items.map(({ size, ...item }) => ({ ...item, ...(size === undefined ? {} : { size: Number(size) }) })) };
  } finally { codec.dispose(); }
}

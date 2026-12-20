import type { CloudStorage } from '../../sync-providers/api.ts';
import { listAllChangeKeys } from './change-keys.ts';
import { readRemoteInstanceId } from './change-availability.ts';
import { validateRemoteFormat, type ValidateRemoteFormatOptions } from './remote-format.ts';
import { readDeviceManifests } from './remote-manifest.ts';
import type { SyncManifest } from './merge.ts';

export type RecordRootState = 'empty' | 'populated' | 'unknown';

/** Empty means no record history. Format metadata, a lease or a download-only
 * device manifest can exist before the first record is ever uploaded. */
export async function inspectRecordRoot(
  storage: CloudStorage, options: ValidateRemoteFormatOptions, checked?: ReadonlyMap<string, SyncManifest>,
): Promise<Exclude<RecordRootState, 'unknown'>> {
  const manifests = checked ?? await readDeviceManifests(storage, { ...options, preserveAliases: true });
  for (const manifest of manifests.values()) {
    if (manifest.published_max_seq > 0 || Object.values(manifest.cursors).some(cursor => cursor > 0)
      || Object.keys(manifest.snapshot_seen).length
      || Object.values(manifest.databases).some(state => state.data_version > 0)) return 'populated';
  }
  if ((await listAllChangeKeys(storage)).length) return 'populated';
  const v5 = await storage.listOutcome('sync-v5');
  if (v5.truncated) throw new Error('V5 记录列表被截断，无法确认云端为空');
  if (v5.files.length) return 'populated';
  const { checkpoint } = await validateRemoteFormat(storage, false, options);
  if (checkpoint && (checkpoint.complete || checkpoint.generation > 0 || checkpoint.compaction_marker_key
    || Object.values(checkpoint.shard_cursors).some(cursor => cursor > 0))) return 'populated';
  // A malformed or unreadable instance must never be mistaken for a blank root.
  await readRemoteInstanceId(storage);
  return 'empty';
}

export async function requireEmptyRecordRoot(
  storage: CloudStorage, options: ValidateRemoteFormatOptions, checked?: ReadonlyMap<string, SyncManifest>,
): Promise<void> {
  options.assertLeaseHealthy?.();
  let state;
  try { state = await inspectRecordRoot(storage, options, checked); }
  catch (error) {
    throw new Error(`[E_SYNC_INITIALIZE_EMPTY_REFUSED] 无法确认云端为空，已停止初始化。 ${error instanceof Error ? error.message : String(error)}`);
  }
  options.assertLeaseHealthy?.();
  if (state !== 'empty') throw new Error('[E_SYNC_INITIALIZE_EMPTY_REFUSED] 云端已包含同步记录，请先下载或使用双向同步。');
}

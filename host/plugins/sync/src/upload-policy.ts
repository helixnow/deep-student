/** commands_sync.rs:35-80. Policy storage is deliberately separate from row/file storage. */
import { CloudSyncManager, type CloudStorage, type CloudSyncManagerOptions, type RuntimeCloudStorageConfig, type SyncProviderService } from '../../sync-providers/api.ts';
import type { StorageService } from '../../../platform/storage/api.ts';
import { inferDatabaseFromTable } from '../repository/apply-databases.ts';
import { hasPendingCascadeEdit } from '../repository/cascade-guard.ts';
import { concurrentReviews } from '../repository/review-conflicts.ts';
import { latestPublishedVersion } from '../repository/apply-record.ts';
import { logicalSyncRecordKey, resolveLegacyCompositeUpsertId } from '../repository/sqlite-values.ts';
import { recordDeletionState, removed, reviewOwner, type EngineChange } from './change-payload.ts';

function identity(row: EngineChange): string {
  const database = row.database_name ?? inferDatabaseFromTable(row.table_name);
  const id = resolveLegacyCompositeUpsertId(row.table_name, row.record_id, row.data);
  return database + '.' + logicalSyncRecordKey(row.table_name, id);
}

/** Publishing first erases the pending flag that normally protects both
 * sides of a delete/edit conflict. An ordinary upsert carries deleted_at=null
 * even when its author has never seen the deletion. */
export function assertNoUploadDeleteConflict(
  local: readonly EngineChange[], unseen: readonly EngineChange[], storage?: StorageService,
): void {
  if (!local.length || !unseen.length) return;
  const reject = () => new Error('[E_SYNC_UPLOAD_DELETE_CONFLICT] 仅上传可能覆盖另一台设备的编辑或恢复已删除的记录。请先执行双向同步，处理冲突后再试。');
  if (storage) for (const name of ['vfs', 'chat_v2', 'mistakes'] as const) {
    const belongs = (row: EngineChange) => (row.database_name ?? inferDatabaseFromTable(row.table_name)) === name;
    const writing = local.filter(belongs);
    if (writing.length && unseen.some(belongs)
      && hasPendingCascadeEdit(storage.database(name), unseen.filter(belongs), writing)) throw reject();
    if (name === 'mistakes' && writing.some(row => row.table_name === 'fsrs_card_states')) {
      // Two devices can both delete the old state yet publish incompatible
      // replacements. The old ID alone would appear to agree on deletion.
      const { purged } = concurrentReviews(storage.database(name), unseen);
      if (writing.some(row => {
        const owner = reviewOwner(row);
        return owner && purged.has(owner);
      })) throw reject();
    }
  }
  const outgoing = new Map<string, ReturnType<typeof recordDeletionState>>();
  const deletingCards = new Set<string>();
  const reviewingCards = new Set<string>();
  // The collector emits synthetic dependencies first and real edits in log order.
  for (const row of local) {
    outgoing.set(identity(row), recordDeletionState(row));
    const owner = reviewOwner(row);
    if (owner && !removed(row)) reviewingCards.add(owner);
    if (row.table_name === 'anki_cards') {
      if (removed(row)) deletingCards.add(row.record_id);
      else deletingCards.delete(row.record_id);
    }
  }
  const histories = new Map<string, EngineChange[]>();
  for (const row of unseen) {
    const key = identity(row);
    if (!outgoing.has(key) && !(row.table_name === 'anki_cards' && reviewingCards.has(row.record_id))
        && !(deletingCards.size && (row.table_name === 'fsrs_card_states' || row.table_name === 'fsrs_review_logs'))) continue;
    const rows = histories.get(key) ?? [];
    rows.push(row);
    histories.set(key, rows);
  }
  for (const [key, rows] of histories) {
    const row = latestPublishedVersion(rows);
    if (!row) continue;
    const owner = reviewOwner(row);
    if ((outgoing.has(key) && outgoing.get(key) !== recordDeletionState(row))
        || (owner && !removed(row) && deletingCards.has(owner))
        || (row.table_name === 'anki_cards' && removed(row) && reviewingCards.has(row.record_id))) {
      throw reject();
    }
  }
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
export function configEncryptionPassword(config: { encryptionPassword?: string | null }): string | null {
  return config.encryptionPassword == null || config.encryptionPassword === '' ? null : config.encryptionPassword;
}
export async function enforceRecordUploadEncryptionPolicy(
  storage: CloudStorage, deviceId: string, password: string | null, crypto: CloudSyncManagerOptions,
): Promise<void> {
  try { await new CloudSyncManager(storage, deviceId, crypto).enforceEncryptionPolicyBeforeUploadWithPassword(password); }
  catch (error) { throw new Error(`同步加密一致性检查未通过: ${message(error)}`); }
}
export async function enforceRecordUploadEncryptionPolicyForConfig(
  provider: SyncProviderService, config: RuntimeCloudStorageConfig, deviceId: string, crypto: CloudSyncManagerOptions,
): Promise<void> {
  let storage;
  try { storage = await provider.createStorage(config); }
  catch (error) { throw new Error(`创建云存储失败: ${message(error)}`); }
  await enforceRecordUploadEncryptionPolicy(storage, deviceId, configEncryptionPassword(config), crypto);
}

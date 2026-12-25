import { fs } from '../src/local-runtime.ts';
import type { SqlExecutor, StorageService } from '../../../platform/storage/api.ts';
import type { CloudStorage } from '../../sync-providers/api.ts';
import { readDeletionQueue, finishDeletionQueue, cancelRetainedDeletions, pendingPluginFiles, DELETION_BATCH_SIZE, type DeletionKind, type QueuedDeletion } from '../repository/deletion-queues.ts';
import { sanitizeAssetKey } from './asset-filenames.ts';
import { referencedBlobHashes } from '../repository/blob-file-refs.ts';
import { assetDeletionKey, markBlobDeletions, markAssetDeletions, markWorkspaceDeletions, type DeletionOptions } from './file-deletions.ts';
import type { SyncLogger } from './log.ts';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
export async function drainDeletionQueue(local: StorageService, cloud: CloudStorage, kind: DeletionKind, options: DeletionOptions & {
  logger: SyncLogger;
  preflightOnly?: boolean;
  enterDeleteWrite?: () => void;
  retainedNoteAssets?: () => ReadonlySet<string>;
  beforePublish?: (db: SqlExecutor, name: 'vfs' | 'chat_v2', queued: readonly QueuedDeletion[]) => Promise<void>;
}): Promise<number> {
  const name = kind === 'workspace' ? 'chat_v2' : 'vfs', path = local.pathOf(name);
  if (!fs.existsSync(path)) return 0;
  let db;
  try { db = local.openFile(path, { profile: 'plain' }); }
  catch (error) { throw new Error(`打开 ${name}.db 失败（无法传播 ${kind} 删除队列）: ${message(error)}`); }
  try {
    // Temporarily disabled assets stay pending. Cancel obsolete keys in a
    // separate bounded batch so they never consume a publication slot.
    const obsolete: QueuedDeletion[] = [];
    const pluginManifests = new Map<string, boolean>();
    const eligible = (row: QueuedDeletion) => {
      if (assetDeletionKey(row.id, options, pluginManifests)) return true;
      if (obsolete.length < DELETION_BATCH_SIZE && !assetDeletionKey(row.id)) obsolete.push(row);
      return false;
    };
    let queued;
    try { queued = readDeletionQueue(db, kind, kind === 'asset' ? eligible : undefined); }
    catch (error) { throw new Error(`读取 ${kind} 删除队列失败: ${message(error)}`); }
    if (!queued.length && !obsolete.length) return 0;
    await options.beforePublish?.(db, name, queued);
    if (options.preflightOnly) return 0;
    if (obsolete.length) {
      options.enterDeleteWrite?.();
      db.transaction(tx => cancelRetainedDeletions(tx, 'asset', obsolete));
    }
    const retained = kind === 'blob' ? referencedBlobHashes(db, queued.map(row => row.id))
      : kind === 'asset' && queued.some(row => row.id.startsWith('active/notes_assets/'))
        ? options.retainedNoteAssets?.() : undefined;
    const cancelled = queued.filter(row => retained?.has(kind === 'asset' ? sanitizeAssetKey(row.id) ?? row.id : row.id));
    if (cancelled.length && kind !== 'workspace') {
      options.enterDeleteWrite?.();
      db.transaction(tx => cancelRetainedDeletions(tx, kind, cancelled));
    }
    let rows = cancelled.length ? queued.filter(row => !cancelled.includes(row)) : queued;
    if (rows.length === 0) return 0;
    const finish = (success: boolean) => {
      options.enterDeleteWrite?.();
      db.transaction(tx => finishDeletionQueue(tx, kind, rows, success));
    };
    options.enterDeleteWrite?.();
    try {
      if (kind === 'blob') await markBlobDeletions(cloud, rows.map(row => [row.id, row.path, row.size, row.deletedAt]), options);
      else if (kind === 'asset') {
        // The local manifest may have changed during beforePublish.
        const sending = new Map(rows.map(row => [row.id, row.deletedAt]));
        const sent = await markAssetDeletions(cloud, rows.map(row => [row.id, row.size, row.deletedAt]), {
          ...options, canDeletePluginManifest: key => !pendingPluginFiles(db, key, id => !!assetDeletionKey(id), sending),
        });
        rows = rows.filter(row => sent.has(row.id));
        if (!rows.length) return 0;
      } else await markWorkspaceDeletions(cloud, rows.map(row => [row.id, row.deletedAt]), options);
    } catch (error) {
      const detail = `批量传播 ${kind} 删除失败（将重试 ${rows.length} 条）: ${message(error)}`;
      options.logger.warn(`[data_governance] ${detail}`);
      finish(false);
      throw new Error(detail);
    }
    finish(true);
    options.logger.info(`[data_governance] ${kind} 删除队列已批量传播 ${rows.length} 条到云端`);
    return rows.length;
  } finally { local.close(db); }
}

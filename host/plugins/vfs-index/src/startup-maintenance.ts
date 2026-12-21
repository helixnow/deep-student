/**
 * Startup maintenance from `src/lib.rs`:
 * - 1646-1656: after 6 s, `LanceVectorStore::new` (base RAG schema) then
 *   `optimize_chat_tables(Some(7), None, false)` and `optimize_kb_tables(Some(7), None, false)`;
 *   every failure is ignored.
 * - 3293-3320: `start_vfs_index_worker` (Lance builds only) runs the one-shot
 *   paged-PDF requeue migration and only warns on failure.
 */
import * as path from '../../../platform/util/path.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { FilesService } from '../../../platform/files/api.ts';
import type { SettingsWithConn } from '../../../platform/settings/api.ts';
import type { LanceEngineService } from '../api.ts';
import { ensureBaseRagSchema } from '../repository/chat-lance.ts';
import { requeuePagedPdfsOnce } from '../repository/index-state.ts';
import { ChatLanceStore } from './chat-embeddings.ts';
import { VfsLanceStore, VFS_LANCE_TABLE_PREFIX } from './lance-store.ts';
import type { LaneLogger } from './logger.ts';

export const STARTUP_LANCE_MAINTENANCE_DELAY_MS = 6_000;
const VFS_OPTIMIZE_MODALITIES = ['text', 'multimodal'] as const;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function vfsLanceBaseFromDb(db: SqlExecutor): string | null {
  const dbPath = (db as { readonly path?: string }).path;
  if (typeof dbPath !== 'string' || dbPath === '' || dbPath === ':memory:') return null;
  return path.join(path.dirname(dbPath), 'lance', 'vfs');
}

export function requeuePagedPdfsAtWorkerStart(vfsDb: SqlExecutor, logger?: LaneLogger): void {
  try {
    const requeued = requeuePagedPdfsOnce(vfsDb);
    if (requeued > 0) {
      logger?.info(`[VfsIndexWorker] Requeued ${requeued} multi-page PDFs for per-page indexing`);
    }
  } catch (error) {
    logger?.warn(`[VfsIndexWorker] Paged PDF requeue migration failed: ${messageOf(error)}`);
  }
}

export interface StartupLanceMaintenanceDeps {
  /** mistakes.db, the `Database` behind `LanceVectorStore`. */
  db: SqlExecutor;
  /** Optional vfs.db handle when optimizing active `vfs_emb_*` tables via `VfsLanceStore`. */
  vfsDb?: SqlExecutor;
  /** Reuse the active worker's optimization window when the store has one. */
  vfsLanceStore?: Pick<VfsLanceStore, 'optimizeAll'> & Partial<Pick<VfsLanceStore, 'maybeOptimizeAll'>>;
  engine: LanceEngineService;
  /** `ctx.files`: Lance directory creation on first connect (async on mobile). */
  files: FilesService;
  lanceEnabled(): boolean;
  logger?: LaneLogger;
  settings?: SettingsWithConn;
}

async function optimizeActiveVfsTables(deps: StartupLanceMaintenanceDeps): Promise<void> {
  // The worker can finish its first batch while startup is compacting.
  // Both paths must claim the same store's maintenance window before I/O.
  if (deps.vfsLanceStore?.maybeOptimizeAll) {
    try { await deps.vfsLanceStore.maybeOptimizeAll(); }
    catch (error) { deps.logger?.warn(`[Lance优化] Startup VFS optimization failed: ${messageOf(error)}`); }
    return;
  }
  if (deps.vfsLanceStore !== undefined) {
    for (const modality of VFS_OPTIMIZE_MODALITIES) {
      await deps.vfsLanceStore.optimizeAll(modality).catch((error: unknown) => {
        deps.logger?.warn(`[Lance优化] Startup VFS ${modality} optimizeAll failed: ${messageOf(error)}`);
        return 0;
      });
    }
    return;
  }

  if (deps.vfsDb !== undefined) {
    const basePath = vfsLanceBaseFromDb(deps.vfsDb) ?? vfsLanceBaseFromDb(deps.db);
    if (basePath === null) return;
    const vfsStore = new VfsLanceStore(deps.vfsDb, {
      basePath,
      adapter: deps.engine,
      ensureBaseDir: () => deps.files.mkdir(basePath, { recursive: true }),
      logger: deps.logger,
    });
    for (const modality of VFS_OPTIMIZE_MODALITIES) {
      await vfsStore.optimizeAll(modality).catch((error: unknown) => {
        deps.logger?.warn(`[Lance优化] Startup VFS ${modality} optimizeAll failed: ${messageOf(error)}`);
        return 0;
      });
    }
    return;
  }

  // Fallback when caller does not inject `vfsLanceStore` / `vfsDb`: compact existing `vfs_emb_*`
  // tables directly under the sibling `lance/vfs` directory.
  const basePath = vfsLanceBaseFromDb(deps.db);
  if (basePath === null) return;
  let connection;
  try {
    connection = await deps.engine.connect(basePath, 'vfs');
  } catch (error) {
    deps.logger?.warn(`[Lance优化] Startup VFS Lance connect failed: ${messageOf(error)}`);
    return;
  }
  let tableNames: string[];
  try {
    tableNames = (await connection.tableNames()).filter((name) => name.startsWith(VFS_LANCE_TABLE_PREFIX));
  } catch (error) {
    deps.logger?.warn(`[Lance优化] Startup VFS Lance table enumeration failed: ${messageOf(error)}`);
    return;
  }
  for (const tableName of tableNames) {
    try {
      const table = await connection.openTable(tableName);
      if (table === null) continue;
      if (table.optimizeAll !== undefined) {
        await table.optimizeAll({ olderThanDays: 7, deleteUnverified: false });
      } else {
        await table.optimize('all', { olderThanDays: 7, deleteUnverified: false });
      }
    } catch (error) {
      deps.logger?.warn(`[Lance优化] Startup optimize failed for ${tableName}: ${messageOf(error)}`);
    }
  }
}

export async function runStartupLanceMaintenance(deps: StartupLanceMaintenanceDeps): Promise<void> {
  // `lance_store_stub` optimizers return Ok(0) without touching settings or Lance.
  if (!deps.lanceEnabled()) {
    try { ensureBaseRagSchema(deps.db, deps.logger); }
    catch (error) { deps.logger?.warn(`[Lance优化] LanceVectorStore::new failed: ${messageOf(error)}`); }
    return;
  }
  let store: ChatLanceStore | null = null;
  try {
    store = ChatLanceStore.create(deps.db, deps.engine, () => deps.files, deps.logger, deps.settings);
  } catch (error) {
    deps.logger?.warn(`[Lance优化] LanceVectorStore::new failed: ${messageOf(error)}`);
  }
  if (store !== null) {
    await store.optimizeChatTables(7, null, false).catch(() => 0);
    await store.optimizeKbTables(7, null, false).catch(() => 0);
  }
  await optimizeActiveVfsTables(deps);
}

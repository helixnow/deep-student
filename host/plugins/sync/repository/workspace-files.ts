/** SQLite operations from mod.rs:10559-10612,10754-10757. */
import { fs, localRuntime } from '../src/local-runtime.ts';
import { dirname, join } from '../../../platform/util/path.ts';
import type { StorageService, DatabaseHandle } from '../../../platform/storage/api.ts';
import { nowEpochNanos } from '../../../platform/time/index.ts';
import { SyncError } from '../src/errors.ts';
import { tableExists } from './sqlite-values.ts';

/** An earlier writer dropped the filename prefix on IDs already beginning
 * with ws_. A deleted index entry identifies these legacy events. */
export function deletedWorkspaceIds(storage?: StorageService): Set<string> {
  if (!storage || !fs.existsSync(storage.pathOf('chat_v2'))) return new Set();
  const db = storage.openFile(storage.pathOf('chat_v2'), { profile: 'plain', mustExist: true });
  try {
    if (!tableExists(db, 'workspace_index') || !tableExists(db, '__sync_delete_versions')) return new Set();
    return new Set(db.all<{ record_id: string }>(
      `SELECT record_id FROM __sync_delete_versions AS deleted WHERE table_name='workspace_index'
       AND NOT EXISTS(SELECT 1 FROM workspace_index WHERE workspace_id=deleted.record_id AND deleted_at IS NULL)`,
    ).map(row => row.record_id));
  } finally { storage.close(db); }
}

function hasWorkspace(db: DatabaseHandle, id: string): boolean {
  if (!tableExists(db, 'workspace')) {
    if (!db.pluck("SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1")) return false;
    throw new SyncError(`Database error: 文件不是工作区数据库: ${id}`);
  }
  const owners = db.all<{ id: string }>('SELECT id FROM workspace LIMIT 2');
  if (!owners.length) return false;
  if (owners.length !== 1 || `ws_${owners[0]!.id}` !== id) {
    throw new SyncError(`Database error: 工作区标识与数据库不匹配: ${id}`);
  }
  return true;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
function discard(path: string): void {
  try { fs.rmSync(path, { force: true }); }
  catch { // boundary-allow empty-catch: mod.rs:10568,10577 explicitly ignores snapshot removal failures.
  }
}
export function createWorkspaceSnapshot(storage: StorageService, path: string, id: string): string {
  const snapshot = join(dirname(path), `${id}.sync-snapshot-${nowEpochNanos()}.db`);
  discard(snapshot);
  let db: DatabaseHandle;
  try { db = storage.openFile(path, { profile: 'plain', mustExist: true }); }
  catch (error) { throw new SyncError(`Database error: 打开工作区数据库失败 ${JSON.stringify(path)}: ${message(error)}`); }
  try {
    try { db.exec('PRAGMA busy_timeout = 5000'); }
    catch { // boundary-allow empty-catch: mod.rs:10571 ignores busy_timeout execution errors.
    }
    try { db.exec(`VACUUM INTO '${snapshot.replaceAll("'", "''")}';`); }
    catch (error) { discard(snapshot); throw new SyncError(`Database error: 创建工作区数据库一致快照失败 ${JSON.stringify(path)}: ${message(error)}`); }
    try { verifyWorkspaceIntegrity(storage, snapshot, id); }
    catch (error) { discard(snapshot); throw error; }
    return snapshot;
  } finally { storage.close(db); }
}
export function checkpointWorkspace(storage: StorageService, path: string, id: string): boolean {
  if (fs.statSync(path).size === 0 && !fs.existsSync(path + '-wal')) return false;
  const db = storage.openFile(path, { profile: 'plain', mustExist: true });
  try {
    db.exec('PRAGMA busy_timeout = 1000');
    const [busy] = db.checkpoint('TRUNCATE');
    if (busy) throw new SyncError(`Database error: 工作区仍有活动连接，已保留原数据库 ${JSON.stringify(path)}`);
    return hasWorkspace(db, id);
  } finally { storage.close(db); }
}
export function verifyWorkspaceIntegrity(storage: StorageService, path: string, id: string): void {
  // SQLite accepts a zero-length file as a new database.
  if (fs.statSync(path).size === 0) throw new SyncError('Database error: 下载的工作区数据库为空');
  const runtime = localRuntime();
  if (runtime.inspectSqliteSnapshot) {
    return runtime.inspectSqliteSnapshot(path, scratch => verifyWorkspaceDatabase(storage, scratch, id));
  }
  verifyWorkspaceDatabase(storage, path, id);
}

function verifyWorkspaceDatabase(storage: StorageService, path: string, id: string): void {
  let db: DatabaseHandle;
  try { db = storage.openFile(path, { profile: { readonly: true }, mustExist: true }); }
  catch (error) { throw new SyncError(`Database error: 打开下载的 SQLite 文件失败 ${JSON.stringify(path)}: ${message(error)}`); }
  try {
    let result;
    try { result = db.pluck<string>('PRAGMA integrity_check'); }
    catch (error) { throw new SyncError(`Database error: 执行 integrity_check 失败 ${JSON.stringify(path)}: ${message(error)}`); }
    if (result?.toLowerCase() !== 'ok') throw new SyncError(`Database error: 下载的 SQLite 文件完整性检查失败 ${JSON.stringify(path)}: ${result}`);
    if (!hasWorkspace(db, id)) throw new SyncError(`Database error: 工作区数据库为空: ${id}`);
  } finally { storage.close(db); }
}

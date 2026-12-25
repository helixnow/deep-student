/** SQLite operations from mod.rs:10559-10612,10754-10757. */
import { fs, localRuntime } from '../src/local-runtime.ts';
import { dirname, join } from '../../../platform/util/path.ts';
import type { StorageService, DatabaseHandle } from '../../../platform/storage/api.ts';
import { assertWorkspaceSchemaVersion } from '../../../platform/storage/workspace-schema-version.ts';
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

function checkVersion(db: DatabaseHandle, id: string): void {
  let value: number | bigint | undefined;
  try { value = db.pluck<number | bigint>('PRAGMA user_version'); }
  catch (error) { throw new SyncError(`Database error: 读取工作区 ${id} 的 user_version 失败: ${message(error)}`); }
  assertWorkspaceSchemaVersion(typeof value === 'bigint' ? Number(value) : value ?? NaN, id);
}

/** Check the main file before even a read-only connection can create WAL sidecars.
 * With a journal the committed schema must be read through SQLite instead. */
export function checkLocalWorkspaceVersion(storage: StorageService, path: string, id: string): void {
  const probe = localRuntime().withWorkspaceProbe;
  const inspect = (file: string, mode: 'standalone' | 'live' | 'copy') => {
    if (mode === 'standalone') return;
    const db = storage.openFile(file, { profile: mode === 'copy' ? 'plain' : { readonly: true }, mustExist: true });
    try { checkVersion(db, id); }
    finally { storage.close(db); }
  };
  if (probe) probe(path, id, inspect);
  else inspect(path, 'live');
}

/** A cold PERSIST journal and a RESERVED writer can both have a zero header.
 * Let SQLite distinguish a hot journal without recovering the live database.
 * A readable file may still have a writer, so require an exclusive lock too. */
export function needsWorkspaceRollback(storage: StorageService, path: string): boolean {
  const db = storage.openFile(path, { profile: { readonly: true }, mustExist: true });
  try {
    db.pluck('PRAGMA user_version');
    return false;
  } catch (error) {
    if (error && typeof error === 'object' && 'sqliteCode' in error && error.sqliteCode === 'SQLITE_READONLY_ROLLBACK') return true;
    throw error;
  } finally { storage.close(db); }
}

export function createWorkspaceSnapshot(storage: StorageService, path: string, id: string, output = dirname(path)): string {
  const snapshot = join(output, `${id}.sync-snapshot-${nowEpochNanos()}.db`);
  discard(snapshot);
  let db: DatabaseHandle;
  try { db = storage.openFile(path, { profile: 'plain', mustExist: true }); }
  catch (error) { throw new SyncError(`Database error: 打开工作区数据库失败 ${JSON.stringify(path)}: ${message(error)}`); }
  try {
    checkVersion(db, id);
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
// SQLite WAL checksums cover the first eight header bytes and page data,
// excluding both salts. A torn salt pair can look old even though the frame
// continues the current checksum chain. Never discard that ambiguous frame.
function continuesWalChecksum(previous: DataView, frame: DataView, littleEndian: boolean): boolean {
  let first = previous.getUint32(16), second = previous.getUint32(20);
  for (let i = 0; i < frame.byteLength; i += 8) {
    if (i === 8 || i === 16) continue;
    first = (first + frame.getUint32(i, littleEndian) + second) >>> 0;
    second = (second + frame.getUint32(i + 4, littleEndian) + first) >>> 0;
  }
  return first === frame.getUint32(16) && second === frame.getUint32(20);
}

/** SQLite's PASSIVE checkpoint stops at the last valid commit. On reuse the
 * file may still contain whole frames from older WAL generations. Each reset
 * increments the first salt and randomizes the second (SQLite WAL format).
 * Never treat a partial or unrecognized frame as harmless padding. */
function checkWalTail(path: string, size: bigint, frames: number, pageSize: number): void {
  const headerSize = 32, stride = 24 + pageSize;
  const end = headerSize + frames * stride;
  if (size === BigInt(end)) return;
  const unsafe = () => new SyncError('工作区 WAL 尾部无法确认提交状态，已保留数据库和日志');
  const runtime = localRuntime();
  if (!runtime.readSync || size > BigInt(Number.MAX_SAFE_INTEGER) ||
      Number(size) < end || (Number(size) - end) % stride !== 0) throw unsafe();
  const fd = runtime.openSync(path + '-wal', 'r');
  try {
    const bytes = new Uint8Array(24);
    const header = new DataView(bytes.buffer);
    if (runtime.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw unsafe();
    const resets = header.getUint32(12), salt1 = header.getUint32(16), salt2 = header.getUint32(20);
    // A new writer can reuse a live wal-index with its own checkpoint counter.
    // Nonzero proves reuse, but cannot bound the age of the remaining frames.
    if (!resets) throw unsafe();
    const littleEndian = (header.getUint32(0) & 1) === 0;
    const boundary = new Uint8Array(stride);
    if (runtime.readSync(fd, bytes, 0, bytes.length, end - stride) !== bytes.length ||
        runtime.readSync(fd, boundary, 0, stride, end) !== stride ||
        continuesWalChecksum(header, new DataView(boundary.buffer), littleEndian)) throw unsafe();
    let previousAge = 0, previousSalt2 = salt2;
    for (let offset = end; offset < Number(size); offset += stride) {
      if (runtime.readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length) throw unsafe();
      const age = (salt1 - header.getUint32(8)) >>> 0;
      const frameSalt2 = header.getUint32(12);
      // Restarts overwrite a prefix. Remaining runs can only get older.
      // Compare the wrapping 32-bit salts within their unambiguous half-range.
      if (header.getUint32(0) === 0 || age === 0 || age >= 0x8000_0000 || age < previousAge ||
          frameSalt2 === salt2 || (age === previousAge && frameSalt2 !== previousSalt2)) throw unsafe();
      previousAge = age;
      previousSalt2 = frameSalt2;
    }
  } finally { runtime.closeSync(fd); }
}

export function checkpointWorkspace(
  storage: StorageService, path: string, id: string, detachedWalSize?: bigint,
): boolean {
  if (fs.statSync(path).size === 0 && !fs.existsSync(path + '-wal')) return false;
  checkLocalWorkspaceVersion(storage, path, id);
  const db = storage.openFile(path, { profile: 'plain', mustExist: true });
  try {
    db.exec('PRAGMA busy_timeout = 1000');
    // A successful TRUNCATE alone does not rule out another WAL connection or
    // a rollback-mode writer. Ask SQLite for exclusivity before touching either.
    db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
    checkVersion(db, id);
    if (detachedWalSize) {
      // SQLite can silently ignore a damaged or unrelated WAL. On the private
      // copy, require evidence of committed frames before allowing cleanup.
      const [busy, frames, written] = db.checkpoint('PASSIVE');
      if (busy || frames <= 0 || written !== frames) throw new SyncError('无法确认工作区 WAL 已提交，已保留数据库和日志');
      checkWalTail(path, detachedWalSize, frames, Number(db.pluck('PRAGMA page_size')));
    }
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
  if (runtime.withWorkspaceProbe) {
    return runtime.withWorkspaceProbe(path, id, (file, mode) => verifyWorkspaceDatabase(storage, file, id, mode === 'copy'));
  }
  verifyWorkspaceDatabase(storage, path, id);
}

function verifyWorkspaceDatabase(storage: StorageService, path: string, id: string, isolated = false): void {
  let db: DatabaseHandle;
  try { db = storage.openFile(path, { profile: isolated ? 'plain' : { readonly: true }, mustExist: true }); }
  catch (error) { throw new SyncError(`Database error: 打开下载的 SQLite 文件失败 ${JSON.stringify(path)}: ${message(error)}`); }
  try {
    checkVersion(db, id);
    let result;
    try { result = db.pluck<string>('PRAGMA integrity_check'); }
    catch (error) { throw new SyncError(`Database error: 执行 integrity_check 失败 ${JSON.stringify(path)}: ${message(error)}`); }
    if (result?.toLowerCase() !== 'ok') throw new SyncError(`Database error: 下载的 SQLite 文件完整性检查失败 ${JSON.stringify(path)}: ${result}`);
    if (!hasWorkspace(db, id)) throw new SyncError(`Database error: 工作区数据库为空: ${id}`);
  } finally { storage.close(db); }
}

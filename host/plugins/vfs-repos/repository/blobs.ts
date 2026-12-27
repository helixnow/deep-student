/** Port of dstu-vfs blob_repo.rs. Physical paths are supplied by the caller. */
import { logError, logInfo, logWarn } from './logger.ts';
import { createHasherSync, sha256HexSync } from '../../../platform/crypto/sync.ts';
import { hostPath as path, basename, dirname, join, win32 } from '../../../platform/util/path.ts';
import { nanoid } from 'nanoid';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { vfsReposLocalRuntime, type LocalReadHandle, type LocalStat, type LocalWriteHandle } from '../src/local-runtime.ts';
import {
  VfsRepositoryError,
  type BlobRepository,
  type StagedBlob,
  type VfsBlob,
} from '../api.ts';
import { databaseResult } from './errors.ts';
import { utcNow } from './timestamps.ts';

export interface BlobDeletionIntent {
  operationId: string;
  hash: string;
  relativePath: string;
  expectedHash: string | null;
  size: number | null;
}

type BlobSource = { kind: 'bytes'; data: Uint8Array } | { kind: 'staged'; staged: StagedBlob };

function localRuntime() {
  return vfsReposLocalRuntime();
}

// A desktop repair may move the staged file before registration. Only the
// verified object may register that exact replacement, and only once.
const preparedUploads = new WeakMap<StagedBlob, { target: string; entry: LocalStat }>();

function unchanged(path: string, before: LocalStat): boolean {
  const after = localRuntime().lstat(path);
  return after.kind === 'file' && after.size === before.size
    && after.mtimeMs === before.mtimeMs && after.identity === before.identity;
}

class StagedBlobValue implements StagedBlob {
  path: string | null;
  hash = '';
  size = 0;
  constructor(path: string) { this.path = path; }
  dispose(): void {
    preparedUploads.delete(this);
    if (this.path !== null) {
      try { localRuntime().removeForce(this.path); }
      catch (error) { logWarn('[VFS::BlobRepo] Failed to remove staged blob:', error); }
      this.path = null;
    }
  }
}

/**
 * blob_repo.rs:299 `absolute_path.with_extension(format!("{}.tmp", nanoid))`: only the final component's
 * extension is replaced (a leading-dot name has none), so the temp file stays beside the blob.
 */
export function blobTempPath(absolutePath: string, id: string, flavor: Pick<typeof path, 'basename'> = path): string {
  const name = flavor.basename(absolutePath);
  const dot = name.lastIndexOf('.');
  const end = absolutePath.lastIndexOf(name) + (dot > 0 ? dot : name.length);
  return `${absolutePath.slice(0, end)}.${id}.tmp`;
}
function invalidState(message: string): VfsRepositoryError {
  return new VfsRepositoryError('VFS_INVALID_OPERATION', `INVALID_STATE: ${message}`);
}
function invalidArgument(param: string, reason: string): VfsRepositoryError {
  return new VfsRepositoryError('VFS_INVALID_ARGUMENT', `Invalid argument '${param}': ${reason}`, { param });
}
function pathParse(path: string, reason: string): VfsRepositoryError {
  return new VfsRepositoryError('VFS_INVALID_ARGUMENT', `Failed to parse path '${path}': ${reason}`);
}
function ioError(prefix: string, error: unknown): VfsRepositoryError {
  const message = error instanceof Error ? error.message : String(error);
  return new VfsRepositoryError('VFS_IO', `IO error: ${prefix}: ${message}`);
}
function conflict(key: string, message: string): VfsRepositoryError {
  return new VfsRepositoryError('VFS_CONFLICT', `CONFLICT(${key}): ${message}`, { key });
}
function notFound(hash: string): VfsRepositoryError {
  return new VfsRepositoryError('VFS_NOT_FOUND', `blob not found: ${hash}`, { resourceType: 'blob', id: hash });
}
function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code : undefined;
}

export function computeBlobHash(data: Uint8Array): string {
  return sha256HexSync(data);
}

/** Rust `build_blob_path`: `{first-2-chars}/{hash}.{ext ?? "bin"}`. */
export function buildBlobPath(blobsDir: string, hash: string, extension?: string | null): [string, string] {
  const prefix = hash.slice(0, Math.min(2, hash.length));
  const ext = extension ?? 'bin';
  const relativePath = `${prefix}/${hash}.${ext}`;
  return [relativePath, join(blobsDir, relativePath)];
}

function readBlobRow(row: Record<string, unknown>): VfsBlob {
  const blob: VfsBlob = {
    hash: String(row.hash),
    relativePath: String(row.relative_path),
    size: Number(row.size),
    refCount: Number(row.ref_count),
    createdAt: Number(row.created_at),
  };
  if (typeof row.mime_type === 'string') blob.mimeType = row.mime_type;
  return blob;
}

function ensureDeletionBoundary(conn: SqlExecutor): void {
  try { conn.exec('PRAGMA synchronous = FULL'); }
  catch {
    throw invalidState('blob physical deletion requires an autocommit connection after metadata commit');
  }
}

function withSavepoint<T>(conn: SqlExecutor, name: string, run: () => T): T {
  conn.exec(`SAVEPOINT ${name}`);
  try {
    const result = run();
    conn.exec(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (error) {
    try { conn.exec(`ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name};`); }
    catch (rollbackError) { logWarn('[VFS::BlobRepo] Savepoint rollback failed:', rollbackError); }
    throw error;
  }
}

function strictlyInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * The existing file must realpath strictly inside realpath(vfs_blobs), the vfs-index
 * `containedBlobPath` rule. A missing target keeps the joined path, except a dangling symlink:
 * a later write through it would create its target wherever it points.
 */
function realTargetInside(blobsDir: string, target: string): boolean {
  let realTarget: string;
  try { realTarget = localRuntime().realpath(target); }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'ENOENT') return false;
    try { return localRuntime().lstat(target).kind !== 'symlink'; }
    catch { return true; }
  }
  let realRoot: string;
  try { realRoot = localRuntime().realpath(blobsDir); }
  catch { return false; }
  return strictlyInside(realRoot, realTarget);
}

/**
 * `blobs.relative_path` arrives through sync, so it is resolved only when it is relative on every
 * platform, has no `..`, no existing directory between vfs_blobs and the file is a symlink, and
 * the file itself resolves inside vfs_blobs.
 */
function containedBlobPath(blobsDir: string, relativePath: string): string | null {
  if (relativePath === '' || win32.parse(relativePath).root !== '') return null;
  const parts = relativePath.split(/[\\/]/);
  if (parts.some(part => part === '..')) return null;
  let current = blobsDir;
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    let isLink: boolean;
    try { isLink = localRuntime().lstat(current).kind === 'symlink'; }
    catch { break; }
    if (isLink) return null;
  }
  const target = join(blobsDir, relativePath);
  return realTargetInside(blobsDir, target) ? target : null;
}

const BLOB_PATH_REASON = 'blob path must remain inside vfs_blobs';

function safeBlobPath(
  blobsDir: string,
  relativePath: string,
  reason = 'blob deletion path must remain relative to vfs_blobs',
): string {
  const resolved = containedBlobPath(blobsDir, relativePath);
  if (resolved === null) throw pathParse(relativePath, reason);
  return resolved;
}

const STREAM_CHUNK_BYTES = 256 * 1024;
const inFlightBlobHashes = new Map<string, number>();

function enterBlobHashGuard(hash: string): () => void {
  inFlightBlobHashes.set(hash, (inFlightBlobHashes.get(hash) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (inFlightBlobHashes.get(hash) ?? 1) - 1;
    if (next <= 0) inFlightBlobHashes.delete(hash);
    else inFlightBlobHashes.set(hash, next);
  };
}

function isBlobHashInFlight(hash: string): boolean {
  return (inFlightBlobHashes.get(hash) ?? 0) > 0;
}

function withImmediateWriteLock<T>(conn: SqlExecutor, name: string, run: () => T): T {
  const outermost = conn.inTransaction === false;
  if (outermost) {
    conn.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      conn.exec('COMMIT');
      return result;
    } catch (error) {
      try { conn.exec('ROLLBACK'); }
      catch (rollbackError) { logWarn('[VFS::BlobRepo] Immediate transaction rollback failed:', rollbackError); }
      throw error;
    }
  }
  return withSavepoint(conn, name, () => {
    // Already inside an enclosing transaction: acquire the SQLite write lock before reading.
    conn.run('UPDATE blobs SET ref_count = ref_count WHERE 0');
    return run();
  });
}

function computeFileHash(filePath: string): string {
  let handle: LocalReadHandle;
  try { handle = localRuntime().openRead(filePath); }
  catch (error) { throw ioError(`Failed to hash ${filePath}`, error); }
  try {
    const hasher = createHasherSync('SHA-256');
    const buffer = new Uint8Array(STREAM_CHUNK_BYTES);
    for (;;) {
      const bytesRead = handle.read(buffer);
      if (bytesRead <= 0) break;
      hasher.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
    }
    return hasher.digestHex();
  } catch (error) {
    throw ioError(`Failed to hash ${filePath}`, error);
  } finally {
    try { handle.close(); }
    catch (closeError) { logWarn('[VFS::BlobRepo] Failed to close file handle after hashing:', closeError); }
  }
}

function readFileChunked(filePath: string, expectedSize: number): Uint8Array {
  let handle: LocalReadHandle;
  try { handle = localRuntime().openRead(filePath); }
  catch (error) { throw ioError(`Failed to read staged blob ${filePath}`, error); }
  try {
    const actualSize = handle.size();
    if (actualSize !== expectedSize) throw invalidState('staged attachment size changed');
    const out = new Uint8Array(actualSize);
    const buffer = new Uint8Array(STREAM_CHUNK_BYTES);
    let offset = 0;
    for (;;) {
      const bytesRead = handle.read(buffer);
      if (bytesRead <= 0) break;
      if (offset + bytesRead > actualSize) throw invalidState('staged attachment size changed');
      out.set(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead), offset);
      offset += bytesRead;
    }
    if (offset !== actualSize) throw invalidState('staged attachment size changed');
    return out;
  } catch (error) {
    if (error instanceof VfsRepositoryError) throw error;
    throw ioError(`Failed to read staged blob ${filePath}`, error);
  } finally {
    try { handle.close(); }
    catch (closeError) { logWarn('[VFS::BlobRepo] Failed to close staged blob handle:', closeError); }
  }
}

function quarantinePath(path: string, operationId: string): string {
  return join(dirname(path), `${basename(path)}.deleting-${operationId}`);
}

export class BlobRepo implements BlobRepository {
  async persistBlob(conn: SqlExecutor, blobsDir: string, data: Uint8Array, extension?: string | null, expectedHash?: string): Promise<string | undefined> {
    const runtime = localRuntime();
    if (!runtime.writeDurableFile && expectedHash === undefined) return undefined;
    const hash = computeBlobHash(data);
    if (expectedHash !== undefined && hash !== expectedHash) throw invalidState('uploaded bytes do not match the existing blob');
    const releaseGuard = enterBlobHashGuard(hash);
    try {
      if (!runtime.writeDurableFile) {
        return await this.verifyRegistered(conn, blobsDir, hash, { kind: 'bytes', data }, true);
      }
      return await this.persistBytes(conn, blobsDir, data, hash, extension ?? null, runtime.writeDurableFile, expectedHash !== undefined);
    } finally {
      releaseGuard();
    }
  }

  storeBlob(conn: SqlExecutor, blobsDir: string, data: Uint8Array, mimeType?: string | null, extension?: string | null, persistedPath?: string): VfsBlob {
    return databaseResult(() => this.storeSource(conn, blobsDir, { kind: 'bytes', data }, mimeType ?? null, extension ?? null, persistedPath));
  }

  stageStream(blobsDir: string, chunks: Iterable<Uint8Array>, maxBytes: number): StagedBlob {
    return databaseResult(() => {
      const stagingDir = join(blobsDir, '.staging');
      try { localRuntime().mkdirp(stagingDir); }
      catch (error) { throw ioError('Failed to create blob staging dir', error); }
      const staged = new StagedBlobValue(join(stagingDir, `${nanoid(16)}.tmp`));
      const hash = createHasherSync('SHA-256');
      let handle: LocalWriteHandle | null = null;
      try {
        handle = localRuntime().openWrite(staged.path!);
        for (const chunk of chunks) {
          staged.size += chunk.length;
          if (staged.size > maxBytes) {
            throw invalidArgument('content', `File too large: max ${Math.trunc(maxBytes / (1024 * 1024))}MB`);
          }
          hash.update(chunk);
          if (chunk.length > 0) handle.write(chunk);
        }
        handle.close();
        handle = null;
        staged.hash = hash.digestHex();
        return staged;
      } catch (error) {
        if (handle !== null) {
          try { handle.close(); }
          catch (closeError) { logWarn('[VFS::BlobRepo] Failed to close staged blob write handle:', closeError); }
        }
        staged.dispose();
        if (error instanceof VfsRepositoryError) throw error;
        throw ioError('Failed to write staged blob', error);
      }
    });
  }

  storeStagedBlob(conn: SqlExecutor, blobsDir: string, staged: StagedBlob, mimeType?: string | null, extension?: string | null, persistedPath?: string): VfsBlob {
    return databaseResult(() => {
      const prepared = preparedUploads.get(staged);
      preparedUploads.delete(staged);
      if (prepared) {
        if (prepared.target !== persistedPath || !unchanged(prepared.target, prepared.entry)) {
          throw conflict('blob.persisted_path', 'The verified recording changed before registration');
        }
      } else if (staged.path === null || (persistedPath !== undefined && !localRuntime().writeDurableFile)) {
        throw invalidState('staged blob already consumed or unavailable');
      }
      const result = this.storeSource(conn, blobsDir, { kind: 'staged', staged }, mimeType ?? null, extension ?? null, persistedPath);
      if (prepared) staged.dispose();
      return result;
    });
  }

  async persistStagedBlob(conn: SqlExecutor, blobsDir: string, staged: StagedBlob, extension?: string | null, expectedHash?: string): Promise<string | undefined> {
    const runtime = localRuntime();
    if (expectedHash !== undefined && staged.hash !== expectedHash) throw invalidState('uploaded bytes do not match the existing blob');
    const releaseGuard = enterBlobHashGuard(staged.hash);
    try {
      if (!runtime.writeDurableFile) {
        if (!staged.path || preparedUploads.has(staged)) throw invalidState('staged blob already consumed or prepared');
        return await this.verifyRegistered(conn, blobsDir, staged.hash, { kind: 'staged', staged }, expectedHash !== undefined);
      }
      let data: Uint8Array;
      if (staged.path === null && staged.size === 0) {
        data = new Uint8Array();
      } else if (staged.path === null) {
        throw invalidState('staged attachment path missing');
      } else {
        data = readFileChunked(staged.path, staged.size);
      }
      if (data.byteLength !== staged.size || computeBlobHash(data) !== staged.hash) {
        throw invalidState('staged attachment changed before persistence');
      }
      return await this.persistBytes(conn, blobsDir, data, staged.hash, extension ?? null, runtime.writeDurableFile, expectedHash !== undefined);
    } finally {
      releaseGuard();
    }
  }

  // A duplicate can return before the metadata transaction. Verify its physical
  // payload here, without incrementing the reference count or changing its suffix.
  private async verifyRegistered(conn: SqlExecutor, dir: string, hash: string, source: BlobSource, required: boolean): Promise<string | undefined> {
    this.assertNotDeleting(conn, hash);
    const row = this.getBlob(conn, hash);
    if (!row) {
      if (required) throw notFound(hash);
      return undefined;
    }
    const size = source.kind === 'bytes' ? source.data.length : source.staged.size;
    if (row.size !== size) throw conflict('blob.size', 'The recorded size does not match the upload');
    const target = safeBlobPath(dir, row.relativePath, BLOB_PATH_REASON);
    const runtime = localRuntime();
    const digest = runtime.hashFile ?? computeFileHash;
    let entry;
    try { entry = runtime.lstat(target); }
    catch (error) {
      if (errorCode(error) !== 'ENOENT') throw ioError('Failed to inspect the existing blob', error);
    }
    if (entry && entry.kind !== 'file') throw invalidState('existing blob is not a regular file');
    const original = source.kind === 'staged' ? source.staged.path : undefined;
    const valid = entry?.size === size && await digest(target) === hash;
    if (!valid && source.kind === 'bytes' && computeBlobHash(source.data) !== hash) {
      throw invalidState('uploaded bytes changed before repair');
    }
    let verified: { path: string; entry: LocalStat } | undefined;
    if (!valid && source.kind === 'staged') {
      const path = source.staged.path;
      if (!path || dirname(path) !== join(dir, '.staging')) throw invalidState('staged attachment path changed');
      const input = runtime.lstat(path);
      if (input.kind !== 'file' || input.size !== size || await digest(path) !== hash) {
        throw invalidState('staged attachment changed before repair');
      }
      verified = { path, entry: input };
    }
    // The hash read yields to other imports, deletion recovery and sync.
    this.assertNotDeleting(conn, hash);
    const current = this.getBlob(conn, hash);
    if (current?.relativePath !== row.relativePath || current.size !== size
      || safeBlobPath(dir, current.relativePath, BLOB_PATH_REASON) !== target) {
      throw conflict('blob.reimport', 'Blob metadata changed during verification');
    }
    if (entry ? !unchanged(target, entry) : runtime.exists(target)) {
      throw conflict('blob.reimport', 'Blob changed during verification');
    }
    if (source.kind === 'staged' && (source.staged.path !== original || preparedUploads.has(source.staged))) {
      throw invalidState('staged attachment changed during verification');
    }
    if (!valid) {
      runtime.mkdirp(dirname(target));
      if (source.kind === 'staged' && (!verified || source.staged.path !== verified.path
        || !unchanged(verified.path, verified.entry))) {
        throw invalidState('staged attachment changed before repair');
      }
      this.publishSource(source, target, verified?.path);
    }
    if (source.kind === 'staged') {
      preparedUploads.set(source.staged, { target, entry: runtime.lstat(target) });
    }
    return target;
  }

  private async persistBytes(conn: SqlExecutor, blobsDir: string, data: Uint8Array, hash: string, extension: string | null,
    write: NonNullable<ReturnType<typeof localRuntime>['writeDurableFile']>, required: boolean): Promise<string> {
    this.assertNotDeleting(conn, hash);
    if (required && !this.blobExists(conn, hash)) throw notFound(hash);
    const [, target] = this.blobPath(conn, blobsDir, hash, extension);
    try { await write(target, data, hash); }
    catch (error) { throw ioError('Failed to persist attachment', error); }
    this.assertNotDeleting(conn, hash);
    if ((required && !this.blobExists(conn, hash)) || this.blobPath(conn, blobsDir, hash, extension)[1] !== target) {
      throw conflict('blob.reimport', 'Blob metadata changed during persistence');
    }
    return target;
  }

  private assertNotDeleting(conn: SqlExecutor, hash: string): void {
    const pending = Number(conn.pluck<number>(`SELECT EXISTS(
        SELECT 1 FROM __file_deletion_journal
        WHERE target_kind = 'blob' AND entity_key = ?1 AND state = 'prepared')`, [hash]) ?? 0) !== 0;
    if (pending) {
      throw conflict('blob.deletion_prepared',
        `Blob ${hash} has a prepared deletion; retry after deletion recovery`);
    }
  }

  private blobPath(conn: SqlExecutor, blobsDir: string, hash: string, extension: string | null): [string, string] {
    const existingRelativePath = conn.pluck<string | null>('SELECT relative_path FROM blobs WHERE hash = ?1', [hash]) ?? null;
    // RUST-FIX(RF-W10-blob-path-containment): blob_repo.rs reuses the stored relative_path unchecked.
    const relativePath = existingRelativePath ?? buildBlobPath(blobsDir, hash, extension)[0];
    return [relativePath, safeBlobPath(blobsDir, relativePath, BLOB_PATH_REASON)];
  }

  private storeSource(conn: SqlExecutor, blobsDir: string, source: BlobSource, mimeType: string | null, extension: string | null, persistedPath?: string): VfsBlob {
    const hash = source.kind === 'bytes' ? computeBlobHash(source.data) : source.staged.hash;
    const releaseGuard = enterBlobHashGuard(hash);
    try {
      return this.storeSourceGuarded(conn, blobsDir, source, hash, mimeType, extension, persistedPath);
    } finally {
      releaseGuard();
    }
  }

  private storeSourceGuarded(conn: SqlExecutor, blobsDir: string, source: BlobSource, hash: string, mimeType: string | null, extension: string | null, persistedPath?: string): VfsBlob {
    const dataLength = source.kind === 'bytes' ? source.data.length : source.staged.size;

    // Reserve the write lock before the first read in a deferred savepoint.
    conn.run('UPDATE blobs SET ref_count = ref_count WHERE 0');
    this.assertNotDeleting(conn, hash);
    const [relativePath, absolutePath] = this.blobPath(conn, blobsDir, hash, extension);

    try { localRuntime().mkdirp(dirname(absolutePath)); }
    catch (error) {
      logError('[VFS::BlobRepo] Failed to create blob directory:', error);
      throw ioError('Failed to create blob directory', error);
    }

    let shouldWrite: boolean;
    try {
      const entry = localRuntime().stat(absolutePath);
      shouldWrite = entry.kind !== 'file' || entry.size !== dataLength;
    }
    catch { shouldWrite = true; }
    if (persistedPath !== undefined && (persistedPath !== absolutePath || shouldWrite)) {
      throw conflict('blob.persisted_path', 'The persisted attachment changed before its metadata could be committed');
    }

    if (shouldWrite || (persistedPath === undefined && localRuntime().hashFile && computeFileHash(absolutePath) !== hash)) {
      this.publishSource(source, absolutePath);
    }

    const now = Date.now();
    const stored = withSavepoint(conn, 'blob_store_metadata', () => {
      const row = conn.get<{ ref_count: number; created_at: number }>(`INSERT INTO blobs
          (hash, relative_path, size, mime_type, ref_count, created_at)
        VALUES (?1, ?2, ?3, ?4, 1, ?5)
        ON CONFLICT(hash) DO UPDATE SET ref_count = ref_count + 1
        RETURNING ref_count, created_at`, [hash, relativePath, dataLength, mimeType, now]);
      conn.run(`UPDATE __file_deletion_journal
          SET state = 'cancelled', cancelled_at = ?2,
              last_error = 'blob recreated before deletion was published'
        WHERE target_kind = 'blob' AND entity_key = ?1 AND state IN ('prepared', 'ready')`,
      [hash, utcNow()]);
      conn.run('DELETE FROM __blob_deletion_queue WHERE hash = ?1', [hash]);
      if (row === undefined) throw new VfsRepositoryError('VFS_STORAGE', 'Database error: INSERT returned no row');
      return row;
    });

    const blob: VfsBlob = {
      hash, relativePath, size: dataLength, refCount: Number(stored.ref_count), createdAt: Number(stored.created_at),
    };
    if (mimeType !== null) blob.mimeType = mimeType;
    return blob;
  }

  private publishSource(source: BlobSource, absolutePath: string, verifiedPath?: string): void {
    if (source.kind === 'staged') {
      const stagedPath = verifiedPath ?? source.staged.path;
      if (stagedPath === null) throw new VfsRepositoryError('VFS_INTERNAL', 'Internal error: staged blob already consumed');
      try { localRuntime().rename(stagedPath, absolutePath); }
      catch (error) {
        logError('[VFS::BlobRepo] Failed to move staged blob into place:', error);
        throw ioError('Failed to move staged blob into place', error);
      }
      source.staged.path = null;
    } else {
      const tempPath = blobTempPath(absolutePath, nanoid(8));
      const removeTemp = (): void => {
        try { localRuntime().removeForce(tempPath); }
        catch (cleanupError) { logWarn('[VFS::BlobRepo] Failed to remove temp blob file:', cleanupError); }
      };
      // blob_repo.rs:301-322: create / write_all / flush fail as separate branches.
      let handle: LocalWriteHandle;
      try { handle = localRuntime().openWrite(tempPath); }
      catch (error) {
        logError('[VFS::BlobRepo] Failed to create temp blob file:', error);
        removeTemp();
        throw ioError('Failed to create temp blob file', error);
      }
      // Rust drops the File after a write error; only the first failure is reported.
      let failure: { stage: 'write' | 'flush'; error: unknown } | null = null;
      try { handle.write(source.data); }
      catch (error) { failure = { stage: 'write', error }; }
      try { handle.close(); }
      catch (error) { failure ??= { stage: 'flush', error }; }
      if (failure !== null) {
        logError(`[VFS::BlobRepo] Failed to ${failure.stage} temp blob file:`, failure.error);
        removeTemp();
        throw ioError(`Failed to ${failure.stage} temp blob file`, failure.error);
      }
      try { localRuntime().rename(tempPath, absolutePath); }
      catch (error) {
        removeTemp();
        logError('[VFS::BlobRepo] Failed to rename temp blob to final path:', error);
        throw ioError('Failed to rename temp blob to final path', error);
      }
    }
  }

  getBlob(conn: SqlExecutor, hash: string): VfsBlob | null {
    return databaseResult(() => {
      const row = conn.get('SELECT hash, relative_path, size, mime_type, ref_count, created_at FROM blobs WHERE hash = ?1', [hash]);
      return row === undefined ? null : readBlobRow(row);
    });
  }

  blobExists(conn: SqlExecutor, hash: string): boolean {
    return databaseResult(() => Number(conn.pluck<number>(
      'SELECT COUNT(*) FROM blobs WHERE hash = ?1', [hash]) ?? 0) > 0);
  }

  getBlobPath(conn: SqlExecutor, blobsDir: string, hash: string): string | null {
    return databaseResult(() => {
      const blob = this.getBlob(conn, hash);
      if (blob === null) return null;
      // RUST-FIX(RF-W10-blob-path-containment): blob_repo.rs get_blob_path joins the synced relative_path unchecked.
      const resolved = containedBlobPath(blobsDir, blob.relativePath);
      if (resolved === null) {
        logWarn(`[VFS::BlobRepo] Ignoring blob ${hash}: relative_path is outside vfs_blobs: ${blob.relativePath}`);
      }
      return resolved;
    });
  }

  resolveBlobPath(blobsDir: string, relativePath: string): string | null {
    return containedBlobPath(blobsDir, relativePath);
  }

  incrementRef(conn: SqlExecutor, hash: string): number {
    return databaseResult(() => {
      const row = conn.get<{ ref_count: number }>(
        'UPDATE blobs SET ref_count = ref_count + 1 WHERE hash = ?1 RETURNING ref_count', [hash]);
      if (row === undefined) throw notFound(hash);
      return Number(row.ref_count);
    });
  }

  decrementRef(conn: SqlExecutor, hash: string): number {
    return databaseResult(() => {
      const row = conn.get<{ ref_count: number }>(
        'UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE hash = ?1 RETURNING ref_count', [hash]);
      if (row === undefined) throw notFound(hash);
      return Number(row.ref_count);
    });
  }

  cleanupBlob(conn: SqlExecutor, blobsDir: string, hash: string): boolean {
    return databaseResult(() => {
      ensureDeletionBoundary(conn);
      this.recoverPreparedBlobDeletionsInternal(conn, blobsDir);
      return this.cleanupBlobAfterRecovery(conn, blobsDir, hash);
    });
  }

  private cleanupBlobAfterRecovery(conn: SqlExecutor, blobsDir: string, hash: string): boolean {
    const blob = this.getBlob(conn, hash);
    if (blob === null || blob.refCount > 0) return false;
    const intent = this.prepareBlobDeletion(conn, blobsDir, blob);
    if (intent === null) return false;
    this.finishBlobDeletion(conn, blobsDir, intent);
    return true;
  }

  recoverPreparedBlobDeletions(conn: SqlExecutor, blobsDir: string): number {
    return databaseResult(() => {
      ensureDeletionBoundary(conn);
      return this.recoverPreparedBlobDeletionsInternal(conn, blobsDir);
    });
  }

  private recoverPreparedBlobDeletionsInternal(conn: SqlExecutor, blobsDir: string, bestEffort = false): number {
    const rows = conn.all(`SELECT operation_id, entity_key, local_path, expected_hash, size
      FROM __file_deletion_journal
      WHERE target_kind = 'blob' AND state = 'prepared'
      ORDER BY prepared_at, operation_id`);
    let recovered = 0;
    for (const row of rows) {
      const intent: BlobDeletionIntent = {
        operationId: String(row.operation_id),
        hash: String(row.entity_key),
        relativePath: String(row.local_path),
        expectedHash: row.expected_hash === null ? null : String(row.expected_hash),
        size: row.size === null ? null : Number(row.size),
      };
      if (!bestEffort) {
        this.finishBlobDeletion(conn, blobsDir, intent);
        recovered++;
        continue;
      }
      try {
        this.finishBlobDeletion(conn, blobsDir, intent);
        recovered++;
      } catch (error) {
        logWarn(`[VFS::BlobRepo] Failed to recover prepared blob deletion ${intent.hash} (continuing sweep):`, error);
      }
    }
    return recovered;
  }

  prepareBlobDeletion(conn: SqlExecutor, blobsDir: string, blob: VfsBlob): BlobDeletionIntent | null {
    ensureDeletionBoundary(conn);
    const filePath = safeBlobPath(blobsDir, blob.relativePath);
    let expectedHash: string | null = null;
    let size: number | null;
    if (localRuntime().exists(filePath)) {
      expectedHash = computeFileHash(filePath);
      try { size = localRuntime().stat(filePath).size; }
      catch { size = null; }
    } else {
      size = blob.size;
    }
    const intent: BlobDeletionIntent = {
      operationId: globalThis.crypto.randomUUID(), hash: blob.hash, relativePath: blob.relativePath, expectedHash, size,
    };
    const preparedAt = utcNow();
    return withSavepoint(conn, 'blob_deletion_prepare', () => {
      conn.run(`INSERT INTO __file_deletion_journal (
          operation_id, target_kind, entity_key, local_path,
          expected_hash, size, state, prepared_at
        ) VALUES (?1, 'blob', ?2, ?3, ?4, ?5, 'prepared', ?6)`, [
        intent.operationId, intent.hash, intent.relativePath, intent.expectedHash, intent.size, preparedAt,
      ]);
      const deleted = conn.run('DELETE FROM blobs WHERE hash = ?1 AND ref_count = 0', [intent.hash]).changes;
      return deleted === 1 ? intent : null;
    });
  }

  private finishBlobDeletion(conn: SqlExecutor, blobsDir: string, intent: BlobDeletionIntent): void {
    ensureDeletionBoundary(conn);
    const filePath = safeBlobPath(blobsDir, intent.relativePath);
    const quarantine = quarantinePath(filePath, intent.operationId);
    let conflictInfo: [string, string] | null = null;
    if (localRuntime().exists(quarantine)) {
      conflictInfo = this.blobBaselineConflict(intent, quarantine);
      if (conflictInfo === null) {
        try { localRuntime().remove(quarantine); }
        catch (error) { throw ioError(`Failed to delete claimed blob ${intent.hash}`, error); }
      }
    } else if (localRuntime().exists(filePath)) {
      conflictInfo = this.blobBaselineConflict(intent, filePath);
      if (conflictInfo === null) {
        try { localRuntime().rename(filePath, quarantine); }
        catch (error) { throw ioError(`Failed to claim blob ${intent.hash} for deletion`, error); }
        try { localRuntime().remove(quarantine); }
        catch (error) { throw ioError(`Failed to delete claimed blob ${intent.hash}`, error); }
      }
    }
    if (conflictInfo !== null) {
      this.cancelBlobBaselineConflict(conn, intent, conflictInfo[0], conflictInfo[1]);
    }
    this.markBlobDeletionReady(conn, intent);
  }

  private blobBaselineConflict(intent: BlobDeletionIntent, path: string): [string, string] | null {
    const actual = computeFileHash(path);
    if (intent.expectedHash !== null && intent.expectedHash === actual) return null;
    return [intent.expectedHash ?? '<missing baseline>', actual];
  }

  private cancelBlobBaselineConflict(conn: SqlExecutor, intent: BlobDeletionIntent, expected: string, actual: string): never {
    const message = `blob content changed after prepare: expected=${expected}, actual=${actual}`;
    conn.run(`UPDATE __file_deletion_journal
        SET state = 'cancelled', cancelled_at = ?2, last_error = ?3
      WHERE operation_id = ?1 AND state = 'prepared'`, [intent.operationId, utcNow(), message]);
    throw conflict('blob.deletion_content_changed',
      `Blob deletion ${intent.operationId} cancelled because ${intent.relativePath} changed (expected ${expected}, actual ${actual})`);
  }

  private markBlobDeletionReady(conn: SqlExecutor, intent: BlobDeletionIntent): void {
    const readyAt = utcNow();
    withSavepoint(conn, 'blob_deletion_ready', () => {
      conn.run(`INSERT INTO __blob_deletion_queue (hash, relative_path, size, deleted_at, retry_count)
        VALUES (?1, ?2, ?3, ?4, 0)
        ON CONFLICT(hash) DO UPDATE SET
          relative_path = excluded.relative_path, size = excluded.size,
          deleted_at = excluded.deleted_at, retry_count = 0`,
      [intent.hash, intent.relativePath, intent.size, readyAt]);
      const updated = conn.run(`UPDATE __file_deletion_journal
          SET state = 'ready', ready_at = ?2, last_error = NULL
        WHERE operation_id = ?1 AND state IN ('prepared', 'ready')`, [intent.operationId, readyAt]).changes;
      if (updated !== 1) {
        throw invalidState(`blob deletion operation ${intent.operationId} cannot advance to ready`);
      }
    });
  }

  removeUnregisteredBlobFile(conn: SqlExecutor, blobsDir: string, hash: string): boolean {
    return databaseResult(() => {
      if (hash.length < 2) return false;
      if (isBlobHashInFlight(hash)) return false;
      return withImmediateWriteLock(conn, 'remove_unregistered_blob', () => {
        if (isBlobHashInFlight(hash) || this.blobExists(conn, hash)) return false;
        const hasPendingDeletion = Number(conn.pluck<number>(
          `SELECT EXISTS(
             SELECT 1 FROM __file_deletion_journal
             WHERE target_kind = 'blob' AND entity_key = ?1 AND state = 'prepared'
           )`,
          [hash],
        ) ?? 0) !== 0;
        if (hasPendingDeletion) return false;

        const prefixDir = join(blobsDir, hash.slice(0, 2));
        let entries: string[];
        try { entries = localRuntime().readdir(prefixDir); }
        catch (error) {
          if (errorCode(error) === 'ENOENT') return false;
          throw ioError(`Failed to enumerate orphan blob directory ${prefixDir}`, error);
        }
        let removed = false;
        for (const name of entries) {
          if (!name.startsWith(hash) || name.endsWith('.tmp') || name.includes('.deleting-')) continue;
          if (isBlobHashInFlight(hash) || this.blobExists(conn, hash)) return removed;
          try { localRuntime().remove(join(prefixDir, name)); }
          catch (error) {
            if (errorCode(error) === 'ENOENT') continue;
            throw ioError(`Failed to remove unregistered orphan blob file ${name}`, error);
          }
          removed = true;
        }
        return removed;
      });
    });
  }

  cleanupUnreferenced(conn: SqlExecutor, blobsDir: string): number {
    return databaseResult(() => {
      ensureDeletionBoundary(conn);
      this.recoverPreparedBlobDeletionsInternal(conn, blobsDir, true);
      const hashes = conn.all<{ hash: string }>('SELECT hash FROM blobs WHERE ref_count = 0').map(row => row.hash);
      let cleaned = 0;
      let failed = 0;
      for (const hash of hashes) {
        try {
          if (this.cleanupBlobAfterRecovery(conn, blobsDir, hash)) cleaned++;
        } catch (error) {
          failed++;
          logWarn(`[VFS::BlobRepo] Failed to clean up unreferenced blob ${hash} (continuing sweep):`, error);
        }
      }
      this.sweepStaleTempFiles(blobsDir);
      logInfo(`[VFS::BlobRepo] Cleaned up ${cleaned} unreferenced blobs${failed > 0 ? ` (${failed} failed, skipped)` : ''}`);
      return cleaned;
    });
  }

  private sweepStaleTempFiles(blobsDir: string): void {
    const staleAge = 24 * 60 * 60 * 1000;
    const now = Date.now();
    let removed = 0;
    let prefixEntries: string[];
    try { prefixEntries = localRuntime().readdir(blobsDir); }
    catch { return; }
    for (const prefix of prefixEntries) {
      const prefixPath = join(blobsDir, prefix);
      try { if (localRuntime().stat(prefixPath).kind !== 'directory') continue; }
      catch { continue; }
      let files: string[];
      try { files = localRuntime().readdir(prefixPath); }
      catch { continue; }
      for (const file of files) {
        if (!file.endsWith('.tmp')) continue;
        const path = join(prefixPath, file);
        try {
          const age = now - localRuntime().stat(path).mtimeMs;
          if (age > staleAge) { localRuntime().removeForce(path); removed += 1; }
        } catch (error) { logWarn('[VFS::BlobRepo] Failed to sweep stale temp file:', error); }
      }
    }
    if (removed > 0) logInfo(`[VFS::BlobRepo] Removed ${removed} stale temp files from blobs dir`);
  }

  getBlobRelativePath(conn: SqlExecutor, hash: string): string | null {
    return readBlobRelativePath(conn, hash);
  }
}

/** Owner read of `blobs.relative_path` by hash; returns null when absent. */
export function readBlobRelativePath(conn: SqlExecutor, hash: string): string | null {
  return conn.pluck<string>('SELECT relative_path FROM blobs WHERE hash = ?1', [hash]) ?? null;
}

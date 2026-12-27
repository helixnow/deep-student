/** Filesystem helpers shared by the transports; all errors surface as CloudStorageError. */

import type { DownloadWriter, VerifyDownloadReservation } from '../api.ts';
import { dirname, join } from '../../../platform/util/path.ts';
import { CloudStorageError, ioError } from './errors.ts';
import { fs, writeAllBytes, type LocalFileHandle, type LocalFileStats } from './local-fs.ts';
import { randomHex } from './random.ts';

export interface OpenFile {
  write(data: Uint8Array): Promise<void>;
  /** Read into `buffer` at `offset`, up to `length` bytes; returns bytes read (0 = EOF). */
  read(buffer: Uint8Array, offset: number, length: number): Promise<number>;
  /** `flush()` + `sync_all()` (webdav.rs:1336-1341). */
  sync(): Promise<void>;
  stat(): Promise<{ size: number }>;
  close(): Promise<void>;
  remove(): Promise<void>;
}

export async function createDirAll(path: string, failurePrefix: string): Promise<void> {
  try { await fs.mkdir(path, { recursive: true }); }
  catch (error) { throw new CloudStorageError('FileSystem', `${failurePrefix}: ${ioError(error)}`); }
}

export async function statFile(path: string): Promise<{ size: number }> {
  const info = await fs.stat(path);
  return { size: info.size };
}

/** An offset equal to the object length is useful only if the complete file
 * actually exists. Offset zero always downloads, including empty attachments. */
export async function canReuseCompleteDownload(path: string, offset: number, total: number): Promise<boolean> {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new CloudStorageError('Validation', '下载断点偏移量无效');
  }
  if (offset > total) {
    throw new CloudStorageError('Validation', `本地断点（${offset} 字节）大于云端对象（${total} 字节），断点无效，请删除断点文件后整包重新下载`);
  }
  if (offset === 0 || offset !== total) return false;
  const info = await fs.lstat(path).catch(error => {
    throw new CloudStorageError('FileSystem', `无法读取本地断点文件，请重新下载: ${ioError(error)}`);
  });
  if (!info.isFile() || info.isSymbolicLink() || info.size !== offset) {
    throw new CloudStorageError('FileSystem', `断点文件与续传起点（${offset} 字节）不一致，请重新下载`);
  }
  return true;
}

export async function randomTempName(nearPath: string, prefix: string, suffix: string): Promise<string> {
  const dir = dirname(nearPath);
  const name = `${prefix}${randomHex(8)}${suffix}`;
  return join(dir, name);
}

export async function openFile(path: string, mode: 'r' | 'w' | 'a'): Promise<OpenFile> {
  let handle: LocalFileHandle;
  try {
    await fs.mkdir(dirname(path), { recursive: true });
    handle = await fs.open(path, mode === 'a' ? fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY : mode === 'w' ? 'w' : 'r');
  } catch (error) {
    throw new CloudStorageError('FileSystem', `${mode === 'r' ? '打开文件失败' : '创建文件失败'}: ${ioError(error)}`);
  }
  return fileOperations(path, handle);
}

/** Open a reserved prefix without creating or truncating its name. Even
 * when a server ignores Range, validate the open handle before resetting it. */
export async function openDownloadFile(path: string, start: number, verify?: VerifyDownloadReservation): Promise<OpenFile> {
  if (!verify) {
    const output = await openFile(path, start ? 'a' : 'w');
    try {
      if (start) checkOffset((await output.stat()).size, start);
      return output;
    } catch (error) {
      await output.close();
      throw error;
    }
  }
  const file = await fs.open(path, 'r+').catch(error => {
    throw new DownloadWriteError(error, '打开下载断点');
  });
  let writer: DownloadWriter | void = undefined;
  let resetting = false;
  try {
    const opened = await file.stat();
    writer = await verify(opened, start);
    if (start) checkOffset(opened.size, start);
    else if (opened.size > 0) {
      resetting = true;
      if (!file.truncate) throw new Error('当前存储不支持重置下载断点');
      await file.truncate(0);
    }
    return fileOperations(path, file, start, writer, resetting ? await file.stat() : opened);
  } catch (error) {
    // A failed truncate can leave the old prefix intact or take effect before
    // reporting failure. Only hand off a confirmed reset on the original handle.
    const after = resetting && writer ? await file.stat().catch(() => undefined) : undefined;
    if (after?.size === 0) {
      await fileOperations(path, file, 0, writer, after).close().catch(() => undefined);
    } else {
      await file.close().catch(() => undefined);
    }
    // Reopening a network stream cannot repair a failed local ownership check.
    throw new DownloadWriteError(error, resetting ? '重置下载断点' : '核验下载断点');
  }
}

function checkOffset(size: number, start: number): void {
  if (size !== start) throw new CloudStorageError('FileSystem',
    `断点文件大小（${size} 字节）与续传起点（${start} 字节）不一致，拒绝错位追加`);
}

// A transport retry cannot fix a failed local write or flush.
export class DownloadWriteError extends CloudStorageError {
  constructor(error: unknown, operation = '同步文件') {
    super('FileSystem', `${operation}失败: ${ioError(error)}`);
    this.cause = error;
  }
}

export function fileOperations(
  path: string, handle: LocalFileHandle, position: number | null = null, writer?: DownloadWriter | void,
  written?: LocalFileStats,
): OpenFile {
  let flushed = false;
  let failure: DownloadWriteError | undefined;
  let mark: Awaited<ReturnType<NonNullable<LocalFileHandle['markDownloadWrite']>>> | undefined;
  const sync = async () => {
    try {
      if (mark) {
        written = await mark.restore() ?? written;
        mark = undefined;
      }
      await handle.sync();
      flushed = true;
    } catch (error) {
      if (!writer) throw new CloudStorageError('FileSystem', `同步文件失败: ${ioError(error)}`);
      failure = new DownloadWriteError(error);
      throw failure;
    }
  };
  // A short write can yield to another writer before this chunk is complete.
  const beforeWrite = writer?.beforeWrite && (async () => {
    if (!written || (mark && written.mtimeMs !== mark.mtimeMs)) throw new Error('下载断点已变化');
    await writer.beforeWrite?.(written, await handle.stat());
  });
  const accepted = writer ? async (bytes: Uint8Array) => {
    writer.write(bytes);
    if (position !== null) position += bytes.byteLength;
    flushed = false;
    // A failed fstat must not pair the new digest with the old length.
    written = undefined;
    mark = await handle.markDownloadWrite?.();
    written = await handle.stat();
    if (mark && written.mtimeMs !== mark.mtimeMs) throw new Error('下载断点时间标记未保留');
  } : undefined;
  return {
    async write(data) {
      try {
        await writeAllBytes(handle, data, position, accepted, beforeWrite);
        if (!writer && position !== null) position += data.byteLength;
      } catch (error) {
        if (writer) throw new DownloadWriteError(error, '写入文件');
        throw new CloudStorageError('FileSystem', `写入文件失败: ${ioError(error)}`);
      }
    },
    async read(buffer, offset, length) {
      try {
        const { bytesRead } = await handle.read(buffer, offset, length, null);
        return bytesRead;
      } catch (error) { throw new CloudStorageError('FileSystem', `读取文件失败: ${ioError(error)}`); }
    },
    sync,
    async stat() {
      try { const info = await handle.stat(); return { size: info.size }; }
      catch (error) { throw new CloudStorageError('FileSystem', `读取断点文件元信息失败: ${ioError(error)}`); }
    },
    async close() {
      if (!writer) return handle.close().catch(() => undefined);
      // An interrupted stream can bypass sync. Mobile close retries a dirty
      // flush, and restores the previous revision if that last attempt fails.
      try {
        if (!flushed && !failure) await sync();
      } finally {
        // Retry on the original handle only. The write still reports its first
        // error and finish checks the handle identity and accepted byte count.
        written ??= await handle.stat().catch(() => undefined);
        const finish = () => {
          if (!written) return;
          try { writer.finish(written, flushed); }
          catch (error) { throw failure ?? new DownloadWriteError(error, '核验下载断点'); }
        };
        try { await handle.close(); }
        catch (error) {
          if (flushed) finish();
          throw failure ?? new DownloadWriteError(error, '关闭下载断点');
        }
        finish();
      }
    },
    async remove() { await fs.unlink(path).catch(() => undefined); },
  };
}

/** All transports stage downloads beside the target. Copying onto the target
 * after a failed rename can truncate a previous good backup on a full disk. */
export async function renameOver(from: string, to: string): Promise<void> {
  try { await fs.rename(from, to); }
  catch (error) {
    await fs.unlink(from).catch(() => undefined);
    throw new CloudStorageError('FileSystem', `保存下载文件失败: ${ioError(error)}`);
  }
}

export async function isSymlink(path: string): Promise<boolean> {
  try { return (await fs.lstat(path)).isSymbolicLink(); }
  catch { return false; }
}

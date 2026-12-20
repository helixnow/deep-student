/** Filesystem helpers shared by the transports; all errors surface as CloudStorageError. */

import { dirname, join } from '../../../platform/util/path.ts';
import { CloudStorageError, ioError } from './errors.ts';
import { fs, writeAllBytes, type LocalFileHandle } from './local-fs.ts';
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
  return {
    async write(data) {
      try { await writeAllBytes(handle, data); }
      catch (error) { throw new CloudStorageError('FileSystem', `写入文件失败: ${ioError(error)}`); }
    },
    async read(buffer, offset, length) {
      try {
        const { bytesRead } = await handle.read(buffer, offset, length, null);
        return bytesRead;
      } catch (error) { throw new CloudStorageError('FileSystem', `读取文件失败: ${ioError(error)}`); }
    },
    async sync() {
      try { await handle.sync(); }
      catch (error) { throw new CloudStorageError('FileSystem', `同步文件失败: ${ioError(error)}`); }
    },
    async stat() {
      try { const info = await handle.stat(); return { size: info.size }; }
      catch (error) { throw new CloudStorageError('FileSystem', `读取断点文件元信息失败: ${ioError(error)}`); }
    },
    async close() { await handle.close().catch(() => undefined); },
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

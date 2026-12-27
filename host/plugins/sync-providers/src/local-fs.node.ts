/**
 * sync-providers 本地文件端口的桌面实现（`node:fs/promises` / `node:os`）。
 *
 * 只由桌面入口 `host/plugins/sync-providers/index.ts` 注入；移动端入口（`mobile.ts`）不导入本文件。
 */
import { constants, createReadStream, renameSync } from 'node:fs';
import {
  copyFile, link, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, rmdir, stat, unlink, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { ZipFileWriter } from '../../../platform/zip/node/file.ts';
import type { LocalFileHandle, LocalFileStats, LocalFs, LocalZipWriter } from './local-fs.ts';

export const nodeLocalFs: LocalFs = {
  constants: { O_APPEND: constants.O_APPEND, O_CREAT: constants.O_CREAT, O_WRONLY: constants.O_WRONLY },
  tmpDir() {
    try { return tmpdir(); }
    catch { return ''; }
  },
  mkdir: (path, options) => mkdir(path, options),
  mkdtemp: (prefix) => mkdtemp(prefix),
  stat: async (path): Promise<LocalFileStats> => stat(path),
  lstat: async (path): Promise<LocalFileStats> => lstat(path),
  async open(path: string, flags: string | number = 'r', mode?: number): Promise<LocalFileHandle> {
    const handle = await open(path, flags, mode);
    return {
      write: (data, offset, length, position) => handle.write(data, offset ?? 0, length ?? data.length, position ?? null),
      read: (buffer, offset, length, position) => handle.read(buffer, offset ?? 0, length ?? buffer.length, position ?? null),
      truncate: (size) => handle.truncate(size),
      async markDownloadWrite() {
        // Two writes can have identical kernel timestamps. While the private
        // prefix is open, use a distinct future mtime (never earlier than
        // birthtime, which Darwin/BSD utimensat clamps st_birthtime down to)
        // that any ordinary write resets, even if it only touches an earlier
        // part of the file.
        const current = await handle.stat();
        const birthMs = Number.isFinite(current.birthtimeMs) ? current.birthtimeMs : 0;
        const mtimeMs = Number.isFinite(current.mtimeMs) ? current.mtimeMs : 0;
        const markMs = Math.trunc(Math.max(Date.now(), birthMs, mtimeMs) / 1000) * 1000 + 86_400_000;
        const mark = new Date(markMs);
        await handle.utimes(new Date(), mark);
        return {
          mtimeMs: mark.getTime(),
          async restore() {
            if ((await handle.stat()).mtimeMs !== mark.getTime()) return undefined;
            const now = new Date(Math.max(Date.now(), Math.ceil(birthMs)));
            await handle.utimes(now, now);
            return handle.stat();
          },
        };
      },
      writeFile: (data) => handle.writeFile(data),
      sync: () => handle.sync(),
      stat: async () => handle.stat(),
      close: () => handle.close(),
    };
  },
  readFile: (path) => readFile(path).then((data) => new Uint8Array(data.buffer, data.byteOffset, data.byteLength)),
  writeFile: (path, data) => writeFile(path, data),
  copyFile: (from, to) => copyFile(from, to),
  link: (from, to) => link(from, to),
  async rename(from, to, beforeCommit) {
    if (!beforeCommit) return rename(from, to);
    // Keep the last version check and submission in the same turn.
    beforeCommit();
    renameSync(from, to);
  },
  unlink: (path) => unlink(path),
  rm: (path, options) => rm(path, options),
  rmdir: (path) => rmdir(path),
  readdir: (path) => readdir(path),
  async createZipWriter(path: string): Promise<LocalZipWriter> {
    const writer = await ZipFileWriter.create(path);
    return {
      addFile: (name, sourcePath) => writer.addFile(name, sourcePath).then(() => undefined),
      finish: (options) => writer.finish(options),
      abort: () => writer.abort(),
    };
  },
  async *readChunks(path: string, highWaterMark: number): AsyncIterable<Uint8Array> {
    for await (const chunk of createReadStream(path, { highWaterMark })) yield chunk as Uint8Array;
  },
};

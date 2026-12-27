/**
 * sync 本地运行时端口的桌面实现（`node:fs` / `node:fs/promises` / `node:os`）。
 *
 * 只由桌面入口 `host/plugins/sync/index.ts` 注入；移动端入口（`mobile.ts`）不导入本文件。
 */
import { createNodeCrypto } from '../../../platform/crypto/index.ts';
import {
  closeSync, constants, copyFileSync, existsSync, fstatSync, futimesSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync, writeSync,
} from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { withWorkspaceProbe } from '../../../platform/storage/workspace-probe.node.ts';
import type { LocalAsyncHandle, LocalBigStats, LocalPath, LocalRuntime, LocalStats } from './local-runtime.ts';

const nodeCrypto = createNodeCrypto();

export const nodeLocalRuntime: LocalRuntime = {
  existsSync: (path) => existsSync(path as never),
  realpathSync,
  statSync: (path: LocalPath): LocalStats => statSync(path as never),
  statBigSync: (path: LocalPath): LocalBigStats => statSync(path as never, { bigint: true }) as unknown as LocalBigStats,
  lstatSync: (path: LocalPath): LocalStats => lstatSync(path as never),
  readdirSync: (path: LocalPath) => readdirSync(path as never),
  readdirSyncRaw: (path: LocalPath) => readdirSync(path as never, { encoding: 'buffer' }),
  mkdirSync: (path, options) => mkdirSync(path, options),
  rmSync: (path, options) => rmSync(path, options),
  copyFileSync: (from, to) => copyFileSync(from, to, constants.COPYFILE_EXCL),
  copyFileDurably: (from, to) => copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE),
  readFileSync: (path) => readFileSync(path),
  linkSync,
  renameSync,
  withWorkspaceProbe,
  openSync: (path, flags) => openSync(path, flags as 'w'),
  readSync,
  writeSync: (fd, buffer, offset, length) => writeSync(fd, buffer, offset, length),
  closeSync: (fd) => closeSync(fd),
  tmpDir() {
    try { return tmpdir(); }
    catch { return ''; }
  },
  mkdtemp: (prefix) => mkdtemp(prefix),
  mkdir: (path, options) => mkdir(path, options),
  stat: async (path) => stat(path),
  statBig: async (path) => stat(path, { bigint: true }) as unknown as LocalBigStats,
  async setModifiedTime(path, epochNanos, _contentSha256, expected) {
    const seconds = Number(epochNanos / 1_000n) / 1_000_000;
    if (!expected) return utimes(path, new Date(), seconds);
    // A path-based utimes can follow a replacement after the final group check.
    // Keep the identity check and timestamp update on the same open file.
    const fd = openSync(path, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const file = fstatSync(fd, { bigint: true });
      if (!file.isFile() || file.dev !== expected.dev || file.ino !== expected.ino || file.size !== expected.size ||
          file.ctimeNs !== expected.ctimeNs || file.mtimeNs !== expected.mtimeNs) return null;
      futimesSync(fd, new Date(), seconds);
      // Preserve the version after the timestamp change, before closing the handle.
      return fstatSync(fd, { bigint: true });
    } finally { closeSync(fd); }
  },
  rename: (from, to) => rename(from, to),
  rm: (path, options) => rm(path, options),
  writeFile: (path, data) => writeFile(path, data),
  async open(path: string, flags: string, mode?: number): Promise<LocalAsyncHandle> {
    const handle = await open(path, flags, mode);
    return {
      close: () => handle.close(),
      async transformFrom(source, transform, written) {
        const hash = nodeCrypto.createHasher('SHA-256');
        const output = new WritableStream<Uint8Array>({
          async write(bytes) {
            try {
              for (let offset = 0; offset < bytes.length;) {
                const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, null);
                if (!bytesWritten) throw new Error('File write made no progress');
                hash.update(bytes.subarray(offset, offset + bytesWritten));
                offset += bytesWritten;
              }
            } finally { bytes.fill(0); }
          },
        });
        try {
          const input = await open(source, 'r');
          try { await transform(input.readableWebStream() as ReadableStream<Uint8Array>, output); }
          finally { await input.close(); }
        } finally {
          const digest = hash.digestHex();
          const version = await handle.stat({ bigint: true }).catch(async error => {
            // Do not turn a failed write check into a successful download.
            // The same handle can still identify the output for cleanup.
            const retry = await handle.stat({ bigint: true }).catch(() => undefined);
            if (retry) written(digest, retry);
            throw error;
          });
          written(digest, version);
        }
      },
    };
  },
};

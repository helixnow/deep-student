import {
  closeSync, constants, copyFileSync, lstatSync, mkdtempSync, openSync, readSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertWorkspaceHeaderCompatible } from './workspace-schema-version.ts';

function fileStamp(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('工作区数据库及日志必须为普通文件');
  return stat && { size: stat.size, identity: `${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeNs}` };
}

/** A read-only SQLite open can create -shm or fail if rollback is required.
 * Recover detached journals on an isolated copy. An active WAL must instead
 * be read through the live SQLite connection and its locking protocol. */
export function withWorkspaceProbe<T>(
  path: string, label: string, inspect: (file: string, mode: 'standalone' | 'live' | 'copy') => T,
  options?: { copyStandaloneWal?: boolean },
): T {
  const paths = [path, path + '-wal', path + '-journal', path + '-shm'];
  const before = paths.map(fileStamp);
  const [, wal, journal, shm] = before;
  if (!wal?.size && !journal?.size) {
    const header = new Uint8Array(64);
    const fd = openSync(path, 'r');
    try {
      const size = readSync(fd, header, 0, header.length, 0);
      assertWorkspaceHeaderCompatible(header.subarray(0, size), label);
    } finally { closeSync(fd); }
    // A closed WAL database has no sidecars. SQLite would create them on
    // the original even with SQLITE_OPEN_READONLY. Copy it under the same
    // stability checks as a detached journal if the caller needs to query it.
    if (!options?.copyStandaloneWal || (header[18] !== 2 && header[19] !== 2)) {
      return inspect(path, 'standalone');
    }
  }
  if (wal?.size && shm && !journal?.size) return inspect(path, 'live');
  const dir = mkdtempSync(join(tmpdir(), 'ds-workspace-probe-'));
  try {
    const copy = join(dir, 'workspace.db');
    const flags = constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE;
    copyFileSync(path, copy, flags);
    if (wal?.size) copyFileSync(path + '-wal', copy + '-wal', flags);
    if (journal?.size) copyFileSync(path + '-journal', copy + '-journal', flags);
    if (paths.some((file, i) => fileStamp(file)?.identity !== before[i]?.identity)) {
      throw new Error(`检查期间工作区数据库发生变化: ${label}`);
    }
    return inspect(copy, 'copy');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

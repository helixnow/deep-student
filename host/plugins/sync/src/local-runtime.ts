/**
 * sync 的本地运行时端口（同步 `node:fs` / 异步 `node:fs/promises` / `node:os` 的形状）。
 *
 * 云同步要直接读写真实路径：业务库快照与 WAL、blobs/assets 资产树、导出/导入 JSON、加密对象与断点
 * 临时文件；`getSyncStatus` 还要探测库文件是否存在。这些接口在 Rust 侧是同步的 `std::fs`，移动端没有
 * 可用的同步文件 API，因此这一层用端口隔离：桌面入口 `index.ts` 注入 `node:fs` / `node:fs/promises`
 * 实现（`local-runtime.node.ts`），移动端入口（`mobile.ts`）注入 OPFS 的同步视图与异步持久化端口。
 *
 * 端口方法语义与 Node 同名函数一致（不包装错误），调用方保留原有的 Rust `ioMessage` 文案与分发。
 */
export type LocalPath = string | Uint8Array;

export interface LocalStats {
  readonly size: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** `statSync(path, { bigint: true })`：`size` 与 `mtimeNs` 都按 bigint 精度（Rust `metadata().size()` / `mtime`）。 */
export interface LocalBigStats {
  readonly size: bigint;
  readonly mtimeNs: bigint;
  /** Desktop file identity. OPFS has no inode or metadata-change timestamp. */
  readonly dev?: number | bigint;
  readonly ino?: number | bigint;
  readonly ctimeNs?: bigint;
  readonly revision?: symbol;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** Exclusive output. Desktop can keep writing to the original handle. */
export interface LocalAsyncHandle {
  /** Report the accepted prefix and its handle identity even on a failed write. */
  transformFrom?(
    path: string,
    transform: (input: ReadableStream<Uint8Array>, output: WritableStream<Uint8Array>) => Promise<void>,
    written: (sha256: string, version: LocalBigStats) => void,
  ): Promise<void>;
  close(): Promise<void>;
}

export interface LocalRuntime {
  // ---- 同步（`node:fs`） ----
  existsSync(path: LocalPath): boolean;
  realpathSync?(path: string): string;
  statSync(path: LocalPath): LocalStats;
  /** OPFS uses the already calculated content hash to identify an imported version. */
  statBigSync(path: LocalPath, contentSha256?: string): LocalBigStats;
  lstatSync(path: LocalPath): LocalStats;
  readdirSync(path: LocalPath): string[];
  /** `readdirSync(path, { encoding: 'buffer' })`：原始字节名，用于按字节保留文件名。 */
  readdirSyncRaw(path: LocalPath): Uint8Array[];
  mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): string | undefined;
  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  copyFileSync(from: string, to: string): void;
  readFileSync(path: string): Uint8Array;
  /** Keep the previous workspace inode reachable across rename or unlink. */
  linkSync?(from: string, to: string): void;
  /** Move a late SQLite sidecar off the live database name without yielding. */
  renameSync?(from: string, to: string): void;
  withWorkspaceProbe?(path: string, label: string, inspect: (file: string, mode: 'standalone' | 'live' | 'copy') => void): void;
  /** Ordinary OPFS files are outside SQLite's synchronous-access pool. */
  inspectSqliteSnapshot?(path: string, inspect: (poolPath: string) => void): void;
  openSync(path: string, flags: string): number;
  readSync?(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): number;
  writeSync(fd: number, buffer: Uint8Array, offset: number, length: number): number;
  closeSync(fd: number): void;

  // ---- 异步（`node:fs/promises` / `node:os`） ----
  /** `os.tmpdir()`；取不到时为空串。 */
  tmpDir(purpose?: 'upload'): string;
  mkdtemp(prefix: string): Promise<string>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>;
  stat(path: string): Promise<LocalStats>;
  statBig(path: string): Promise<LocalBigStats>;
  /** A null result means the open file did not match the expected version. */
  setModifiedTime?(path: string, epochNanos: bigint, contentSha256?: string, expected?: LocalBigStats): Promise<void | LocalBigStats | null>;
  /** Some legacy assets have a verified digest but no source timestamp. */
  markUntimedDownload?(path: string, contentSha256: string): void;
  /** A synchronous in-memory copy is insufficient when publication is backed by OPFS. */
  copyFileDurably(from: string, to: string): Promise<void>;
  /** Pin the verified worker revision for queued publication or cleanup. */
  rename(from: string, to: string, expectedRevision?: symbol): Promise<void>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }, expectedRevision?: symbol): Promise<void>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  open(path: string, flags: string, mode?: number): Promise<LocalAsyncHandle>;
}

export class LocalRuntimeUnavailableError extends Error {
  constructor(operation: string) {
    super(`local filesystem unavailable: ${operation}`);
    this.name = 'LocalRuntimeUnavailableError';
  }
}

const unavailableStats = (operation: string): never => { throw new LocalRuntimeUnavailableError(operation); };

/** 缺省端口：没有本地文件系统（移动端 / 未注入）。 */
const unavailable: LocalRuntime = {
  existsSync: () => false,
  statSync: (path) => unavailableStats(`stat ${String(path)}`),
  statBigSync: (path) => unavailableStats(`stat ${String(path)}`),
  lstatSync: (path) => unavailableStats(`lstat ${String(path)}`),
  readdirSync: (path) => unavailableStats(`readdir ${String(path)}`),
  readdirSyncRaw: (path) => unavailableStats(`readdir ${String(path)}`),
  mkdirSync: (path) => unavailableStats(`mkdir ${path}`),
  rmSync: () => undefined,
  copyFileSync: (from) => unavailableStats(`copy ${from}`),
  copyFileDurably: async (from) => unavailableStats(`copy ${from}`),
  readFileSync: (path) => unavailableStats(`read ${path}`),
  openSync: (path) => unavailableStats(`create ${path}`),
  writeSync: () => unavailableStats('write'),
  closeSync: () => undefined,
  tmpDir: () => '',
  mkdtemp: async (prefix) => unavailableStats(`mkdtemp ${prefix}`),
  mkdir: async (path) => unavailableStats(`mkdir ${path}`),
  stat: async (path) => unavailableStats(`stat ${path}`),
  statBig: async (path) => unavailableStats(`stat ${path}`),
  rename: async (from) => unavailableStats(`rename ${from}`),
  rm: async () => undefined,
  writeFile: async (path) => unavailableStats(`write ${path}`),
  open: async (path) => unavailableStats(`open ${path}`),
};

let active: LocalRuntime = unavailable;

/** 入口注入平台实现；`null` 恢复缺省（无本地文件系统）。 */
export function setLocalRuntime(runtime: LocalRuntime | null): void {
  active = runtime ?? unavailable;
}

/** 当前端口；所有按路径的同步本地访问都经它。 */
export function localRuntime(): LocalRuntime {
  return active;
}

/** 稳定门面：调用方直接写 `fs.existsSync(...)`，实现由入口注入。 */
export const fs: LocalRuntime = {
  existsSync: (path) => active.existsSync(path),
  statSync: (path) => active.statSync(path),
  statBigSync: (path, contentSha256) => active.statBigSync(path, contentSha256),
  lstatSync: (path) => active.lstatSync(path),
  readdirSync: (path) => active.readdirSync(path),
  readdirSyncRaw: (path) => active.readdirSyncRaw(path),
  mkdirSync: (path, options) => active.mkdirSync(path, options),
  rmSync: (path, options) => active.rmSync(path, options),
  copyFileSync: (from, to) => active.copyFileSync(from, to),
  copyFileDurably: (from, to) => active.copyFileDurably(from, to),
  readFileSync: (path) => active.readFileSync(path),
  openSync: (path, flags) => active.openSync(path, flags),
  writeSync: (fd, buffer, offset, length) => active.writeSync(fd, buffer, offset, length),
  closeSync: (fd) => active.closeSync(fd),
  tmpDir: purpose => active.tmpDir(purpose),
  mkdtemp: (prefix) => active.mkdtemp(prefix),
  mkdir: (path, options) => active.mkdir(path, options),
  stat: (path) => active.stat(path),
  statBig: (path) => active.statBig(path),
  setModifiedTime: async (...args) => active.setModifiedTime?.(...args),
  markUntimedDownload: (path, contentSha256) => active.markUntimedDownload?.(path, contentSha256),
  rename: (...args) => active.rename(...args),
  rm: (...args) => active.rm(...args),
  writeFile: (path, data) => active.writeFile(path, data),
  open: (path, flags, mode) => active.open(path, flags, mode),
};

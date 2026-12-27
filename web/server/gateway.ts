/**
 * WebUI Server Gateway: pairs `ShellRuntime` (`electron/shell/runtime.ts`) + `assetResponse` +
 * `fsPlugin` / `httpPlugin` / `eventPlugin` with an in-process `serveHost` (`host/kernel/connection.ts`),
 * exposing multi-tab WebSocket IPC, HTTP 206 Range custom-protocol streaming, and browser file staging/export.
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { getAppVersion } from '../../electron/build-info.ts';
import { optString, raw, reqInteger, reqString, reqStringArray, type InvokeInput } from '../../electron/shell/args.ts';
import { assetResponse, sniffMime } from '../../electron/shell/asset-protocol.ts';
import { checkRendererMessage, MAX_LOCAL_INVOKE_PAYLOAD, type MainToRenderer } from '../../electron/shell/bridge-messages.ts';
import { deriveScopes, type DerivedScopes } from '../../electron/shell/capabilities.ts';
import { invalidArgs, missingKey, ShellCommandError } from '../../electron/shell/errors.ts';
import { emitToFilter } from '../../electron/shell/events.ts';
import type { PendingInvoke, ProtocolSink } from '../../electron/shell/host.ts';
import { resolveHostProfile } from '../../electron/shell/host-profile.ts';
import { hostPathEnv, resolveShellOsDirs, type ShellOsDirMap } from '../../electron/shell/os-dirs.ts';
import * as pathOps from '../../electron/shell/path-ops.ts';
import { BaseDirectory, UnknownPathError, type PathEnvironment, type PathResolver } from '../../electron/shell/paths.ts';
import { createPluginFileResolver } from '../../electron/shell/plugin-lock.ts';
import { PluginUiRegistry, servePluginUiRequest } from '../../electron/shell/plugin-ui-protocol.ts';
import { eventPlugin } from '../../electron/shell/plugins/event.ts';
import { fsPlugin } from '../../electron/shell/plugins/fs.ts';
import { httpPlugin } from '../../electron/shell/plugins/http.ts';
import { ShellRuntime, unsupported, type BuiltinPlugin } from '../../electron/shell/runtime.ts';

const TAURI_VERSION = '2.11.5';
import { FsScope, fsScopeFromPatterns } from '../../electron/shell/scope.ts';
import { resolveShellOp } from '../../electron/shell/shell-ops.ts';
import { streamDirectories } from '../../electron/shell/stream-directories.ts';
import { loadTauriConfig, type EffectiveTauriConfig, type ShellPlatform } from '../../electron/shell/tauri-config.ts';

import { CapabilityAcl } from '../../host/kernel/acl.ts';
import { serveHost, type HostSession, type HostTransport } from '../../host/kernel/connection.ts';
import { ContractSet } from '../../host/kernel/contracts.ts';
import { envConfigOverrides, hostCallCallerMode } from '../../host/kernel/env-config.ts';
import {
  HOST_PROTOCOL_VERSION,
  type BackendEvent,
  type Handshake,
  type HostToMain,
  type MainToHostMessage,
  type ShellErrorData,
  type ShellRequest,
} from '../../host/kernel/protocol.ts';

import {
  abort as abortUpload,
  maxBytesForName,
  openStagedUpload,
  stageFromReader,
  stagedReferenceId,
  stagingDir,
  startStagedUploadSweep,
  STAGED_UPLOAD_MAX_BYTES,
  StagedUploadTooLarge,
  type StagedFile,
} from '../../host/platform/storage/staged-upload.ts';

import { decodeRendererMessage, encodeMainMessage } from '../shared/wire.ts';
import {
  BROWSER_SURFACE_DISCONNECTED_EVENT,
  BROWSER_SURFACE_RECONNECTED_EVENT,
  WebBrowserBridge,
} from './browser-bridge.ts';
import { prepareWebFileName } from './file-names.ts';
import type { WebSocketConnection } from './ws.ts';

const STAGED_PREFIX = 'dstu-staged:';
// Only source fields of these legacy commands accept a browser receipt. Native staged
// consumers (VFS, textbooks, notes) take ownership directly in the storage service.
const STAGED_INPUTS = new Map([
  ['get_file_size', 'path'], ['read_file_bytes', 'path'], ['read_file_text', 'path'],
  ['hash_file', 'path'], ['copy_file', 'sourcePath'], ['staged_upload_from_path', 'path'],
  ['import_apkg_to_library', 'path'], ['plugin:manager|install', 'path'],
  ['data_governance_import_zip', 'zipPath'], ['skill_import_zip', 'zipPath'],
]);

// Only a media container can use the larger budget. The browser controls both
// the filename and Content-Type, and may omit the type or send octet-stream.
function hasMediaHeader(head: Buffer): boolean {
  if (head.length < 12) return false;
  const box = head.toString('latin1', 4, 8);
  if (box === 'ftyp') {
    // AVIF and HEIF are also ISO base media files.
    return /^(?:isom|iso\d|mp4.|M4..|qt  |3g..|avc.|dash|F4..|MSNV)$/i.test(head.toString('latin1', 8, 12));
  }
  if (/^(?:audio|video)\//.test(sniffMime(head, ''))) return true;
  const tag = head.toString('latin1', 0, 4);
  const format = head.toString('latin1', 8, 12);
  return ((tag === 'RIFF' || tag === 'RF64') && (format === 'WAVE' || format === 'AVI '))
    || (tag === 'FORM' && (format === 'AIFF' || format === 'AIFC'))
    || tag === 'caff' || tag === 'FLV\x01'
    || head.readUInt32BE(0) === 0x3026b275 // ASF (WMA/WMV)
    || head.readUInt32BE(0) === 0x000001ba || head.readUInt32BE(0) === 0x000001b3 // MPEG
    || (head[0] === 0xff && (head[1]! & 0xe0) === 0xe0 && head[1] !== 0xff) // MPEG audio / ADTS
    || /^(?:moov|mdat|wide|free|skip)$/.test(box)
    || (head[0] === 0x47 && head[188] === 0x47 && head[376] === 0x47)
    || (head[4] === 0x47 && head[196] === 0x47 && head[388] === 0x47);
}

async function probeMedia(reader: AsyncIterableIterator<Uint8Array>) {
  // Include three sync bytes for both 188-byte and 192-byte transport streams.
  const probe = Buffer.alloc(389);
  let remainder: Uint8Array | undefined;
  let filled = 0;
  while (filled < probe.length) {
    const { done, value } = await reader.next();
    if (done) break;
    const part = value.subarray(0, probe.length - filled);
    probe.set(part, filled);
    filled += part.length;
    if (part.length < value.length) remainder = value.subarray(part.length);
  }
  const head = probe.subarray(0, filled);
  async function* replay() {
    yield head;
    if (remainder) yield remainder;
    yield* reader;
  }
  return { isMedia: hasMediaHeader(head), stream: replay() };
}

const EXPORT_TTL_MS = 30 * 60 * 1000;
const HOST_INSTANCE_LOCK_FILE = '.host-instance.lock';

/**
 * `<appDataDir>/.host-instance.lock` 的持有者记录。
 * `startedAt` 让同一进程里的前后两个实例互不误删对方的锁。
 */
interface HostInstanceLockRecord {
  pid: number;
  role: string;
  startedAt: string;
  origin?: string;
}

const errorCode = (error: unknown): string | null =>
  typeof error === 'object' && error !== null && 'code' in error ? String((error as NodeJS.ErrnoException).code) : null;

/**
 * 与 `host/platform/storage/backup-common.ts` 相同的 PID 存活探测：
 * `process.kill(pid, 0)` 抛 `ESRCH` 才算进程已消失；`EPERM` 说明进程存在但属主不同，
 * 仍按存活处理（宁可拒绝启动，也不和别人的数据库并写）。
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== 'ESRCH';
  }
}

function readHostInstanceLock(lockPath: string): Partial<HostInstanceLockRecord> | null {
  let text: string;
  try {
    text = readFileSync(lockPath, 'utf8');
  } catch (error) {
    // 文件不存在或不可读：都按"无法确认持有者"处理，交给接管路径
    void error;
    return null;
  }
  if (text.trim() === '') return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== 'object') return {};
    return parsed as Partial<HostInstanceLockRecord>;
  } catch (error) {
    void error;
    return {};
  }
}

function hostInstanceBusyError(appDataDir: string, holder: Partial<HostInstanceLockRecord>): Error {
  return new Error(
    `appDataDir "${appDataDir}" is already in use by another Deep Student host process`
    + ` (pid=${holder.pid}, role=${holder.role ?? 'unknown'}).`
    + ' Close the other instance or set a separate DS_APP_DATA_DIR.',
  );
}

/**
 * 跨进程单实例排他锁：同一 `appDataDir` 上第二个 `serveHost` 会同时打开 SQLite 数据库、
 * WebUI 暂存目录与同步租约，互相踩写。用 `wx` 原子创建锁文件；文件已存在时读其中的 PID：
 * 外部存活进程 → 立刻拒绝启动；本进程旧锁或崩溃残留 → 安全接管。
 */
function acquireHostInstanceLock(appDataDir: string, record: HostInstanceLockRecord): string {
  const lockPath = join(appDataDir, HOST_INSTANCE_LOCK_FILE);
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd: number;
    try {
      fd = openSync(lockPath, 'wx');
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') {
        throw new Error(
          `cannot create WebUI host instance lock ${JSON.stringify(lockPath)}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const holder = readHostInstanceLock(lockPath) ?? {};
      const holderPid = typeof holder.pid === 'number' ? holder.pid : null;
      if (holderPid !== null && holderPid !== process.pid && isProcessAlive(holderPid)) {
        throw hostInstanceBusyError(appDataDir, holder);
      }
      // 本进程自己的旧锁（同进程重建 gateway）或崩溃残留：删掉后以 `wx` 重建，
      // 重建失败说明另一个进程刚好抢先，下一轮会按存活判定拒绝。
      try {
        unlinkSync(lockPath);
      } catch (unlinkError) {
        if (errorCode(unlinkError) !== 'ENOENT') {
          throw new Error(
            `cannot remove stale WebUI host instance lock ${JSON.stringify(lockPath)}: ${unlinkError instanceof Error ? unlinkError.message : String(unlinkError)}`,
          );
        }
      }
      continue;
    }
    try {
      writeFileSync(fd, JSON.stringify(record));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return lockPath;
  }
  throw hostInstanceBusyError(appDataDir, readHostInstanceLock(lockPath) ?? {});
}

/**
 * 只在锁仍属于本次启动时删除：`pid` + `startedAt` 都对上才 unlink，
 * 避免同一进程里后启动的实例的锁被先退出的实例顺走。
 */
function releaseHostInstanceLock(lockPath: string, record: HostInstanceLockRecord, log: (message: string) => void): void {
  const holder = readHostInstanceLock(lockPath);
  if (holder === null || holder.pid !== record.pid || holder.startedAt !== record.startedAt) return;
  try {
    unlinkSync(lockPath);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      log(`[web-host] cannot remove host instance lock ${JSON.stringify(lockPath)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/**
 * Host 启动后确认根目录的锁仍是自己的。
 *
 * `DataSpaceManager.ensureLayout()` 在首次启动时会把 `appDataDir` 根目录里所有非白名单
 * 条目（锁文件也在内）搬进 `slots/slotA`，于是排他锁会在"首次启动"这段窗口里失效。
 * 启动完成后重新核对：根目录锁缺失 → 重建；被外部存活进程持有 → 立刻报同一个占用错误。
 */
function reassertHostInstanceLock(lockPath: string, appDataDir: string, record: HostInstanceLockRecord): void {
  const holder = readHostInstanceLock(lockPath);
  if (holder !== null && holder.pid === record.pid) return;
  if (holder !== null && typeof holder.pid === 'number' && holder.pid !== record.pid && isProcessAlive(holder.pid)) {
    throw hostInstanceBusyError(appDataDir, holder);
  }
  acquireHostInstanceLock(appDataDir, record);
}

export interface WebGatewayOptions {
  repoRoot?: string;
  appDataDir?: string;
  localOrigin: string;
  debug?: boolean;
  safeMode?: boolean;
  /** 可选的额外上传上限，不能放宽普通文件或媒体各自的限制。 */
  maxStageUploadBytes?: number;
  log?: (message: string) => void;
}

interface ConnectedTab {
  readonly id: string;
  readonly ws: WebSocketConnection;
  retired: boolean;
}

interface PreparedExport {
  path: string;
  contentDisposition: string;
  expiresAt: number;
}

function createPurePathPlugin(): BuiltinPlugin {
  const wrap = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (error) {
      if (error instanceof UnknownPathError) throw new ShellCommandError(error.message);
      if (
        error instanceof Error &&
        (error.message === pathOps.NO_PARENT || error.message === pathOps.NO_EXTENSION || error.message === pathOps.NO_BASENAME)
      ) {
        throw new ShellCommandError(error.message);
      }
      throw error;
    }
  };
  const directoryArg = (input: InvokeInput): number => {
    const v = raw(input, 'directory');
    if (v === undefined) throw missingKey(input.command, 'directory');
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 23) {
      throw invalidArgs(input.command, 'directory', `invalid value: ${JSON.stringify(v)}, expected one of 1..=23`);
    }
    return v;
  };
  return {
    resolve_directory: (input, ctx) => {
      const directory = directoryArg(input);
      const p = optString(input, 'path');
      return wrap(() => ctx.runtime.paths.resolve(directory, p));
    },
    resolve: (input, ctx) => pathOps.resolve(reqStringArray(input, 'paths'), process.cwd(), ctx.runtime.platform),
    normalize: (input, ctx) => pathOps.normalize(reqString(input, 'path'), ctx.runtime.platform),
    join: (input, ctx) => pathOps.join(reqStringArray(input, 'paths'), ctx.runtime.platform),
    dirname: (input, ctx) => wrap(() => pathOps.dirname(reqString(input, 'path'), ctx.runtime.platform)),
    extname: (input, ctx) => wrap(() => pathOps.extname(reqString(input, 'path'), ctx.runtime.platform)),
    basename: (input, ctx) => wrap(() => pathOps.basename(reqString(input, 'path'), optString(input, 'ext'), ctx.runtime.platform)),
    is_absolute: (input, ctx) => pathOps.isAbsolute(reqString(input, 'path'), ctx.runtime.platform),
  };
}

function createPureAppPlugin(): BuiltinPlugin {
  const no = (command: string, reason: string) => unsupported('app', command, reason);
  return {
    version: (_input, ctx) => ctx.runtime.appVersion,
    name: (_input, ctx) => ctx.runtime.config.productName,
    tauri_version: () => TAURI_VERSION,
    identifier: (_input, ctx) => ctx.runtime.config.identifier,
    bundle_type: () => 'web',
    supports_multiple_windows: () => false,
    app_show: () => null,
    app_hide: () => null,
    set_app_theme: () => null,
    set_dock_visibility: () => null,
    default_window_icon: no('default_window_icon', 'image rids are unavailable in WebUI'),
    fetch_data_store_identifiers: no('fetch_data_store_identifiers', 'unavailable in WebUI'),
    remove_data_store: no('remove_data_store', 'unavailable in WebUI'),
  };
}

function createPureResourcesPlugin(): BuiltinPlugin {
  return {
    close: async (input, ctx) => {
      await ctx.runtime.closeResource(ctx.webviewLabel, reqInteger(input, 'rid'));
      return null;
    },
  };
}

function createNoopNotificationPlugin(): BuiltinPlugin {
  return {
    is_permission_granted: () => false,
    request_permission: () => 'denied',
    notify: () => null,
  };
}

function createNoopUpdaterPlugin(): BuiltinPlugin {
  return {
    check: () => null,
    download_and_install: unsupported('updater', 'download_and_install', 'WebUI updates are deployed on the server'),
    download: unsupported('updater', 'download', 'WebUI updates are deployed on the server'),
    install: unsupported('updater', 'install', 'WebUI updates are deployed on the server'),
  };
}

function createNoopShortcutPlugin(): BuiltinPlugin {
  return {
    register: () => null,
    register_all: () => null,
    unregister: () => null,
    unregister_all: () => null,
    is_registered: () => false,
  };
}

/**
 * WebUI 下的 `plugin:process` 适配器：
 * 浏览器会话共享同一个 HTTP/WS 网关进程，不能直接 `process.exit()` 杀掉服务或断开端口；
 * `restart` / `relaunch` 改为异步触发进程内 Host 热重建并同步状态，然后向前端广播 `host://webui-reload`。
 */
function createWebProcessPlugin(onRestart: () => void): BuiltinPlugin {
  return {
    exit: () => null,
    relaunch: () => {
      onRestart();
      return null;
    },
    restart: () => {
      onRestart();
      return null;
    },
  };
}

export function formatShellRequestError(error: unknown): { error: string; errorData?: ShellErrorData } {
  if (error instanceof Error) {
    const maybeData = (error as { data?: unknown }).data;
    if (
      typeof maybeData === 'object' &&
      maybeData !== null &&
      !Array.isArray(maybeData) &&
      typeof (maybeData as Record<string, unknown>).code === 'string' &&
      typeof (maybeData as Record<string, unknown>).message === 'string'
    ) {
      const dataRecord = maybeData as { code: string; message: string; details?: unknown };
      return {
        error: error.message,
        errorData: {
          code: dataRecord.code,
          message: dataRecord.message,
          ...(dataRecord.details !== undefined ? { details: dataRecord.details } : {}),
        },
      };
    }
    return { error: error.message };
  }
  if (typeof error === 'object' && error !== null && !Array.isArray(error)) {
    const record = error as Record<string, unknown>;
    if (record.kind === 'Bridge' && typeof record.code === 'string' && typeof record.message === 'string') {
      const details = Object.hasOwn(record, 'details') ? record.details : undefined;
      return {
        error: `bridge error ${record.code}: ${record.message}`,
        errorData: {
          code: record.code,
          message: record.message,
          ...(details !== undefined ? { details } : {}),
        },
      };
    }
    if (record.kind === 'Timeout' && typeof record.milliseconds === 'number' && Number.isFinite(record.milliseconds)) {
      const message = `bridge call timed out after ${record.milliseconds}ms`;
      return {
        error: message,
        errorData: {
          code: 'TIMEOUT',
          message,
          details: { milliseconds: record.milliseconds },
        },
      };
    }
    if (typeof record.message === 'string') {
      return { error: record.message };
    }
    try {
      return { error: JSON.stringify(error) };
    } catch {
      return { error: String(error) };
    }
  }
  return { error: String(error) };
}

interface HttpProtocolSink extends ProtocolSink {
  ready(): boolean | Promise<boolean>;
}

class InProcessHostBridge {
  private readonly listeners: Array<(message: unknown) => void> = [];
  private readonly pendingInvokes = new Map<string, PendingInvoke & {
    abandon?: () => void;
    earlyBackupResults?: Map<string, string>;
  }>();
  private readonly stagingRoot: string;
  private readonly backupUploads = new Map<string, { id: string; file: StagedFile }>();
  private readonly pendingProtocols = new Map<string, HttpProtocolSink>();
  private queue: MainToHostMessage[] = [];
  private isReady = false;
  private nextSeq = 1;
  private readonly onEvent: (event: BackendEvent) => void;
  private readonly onShellRequest: (request: ShellRequest) => Promise<unknown>;
  private readonly onInvokeSucceeded?: (cmd: string, args: unknown) => void;
  private readonly onFatal?: (reason: string) => void;
  private readonly log: (message: string) => void;

  constructor(deps: {
    stagingRoot: string;
    onEvent: (event: BackendEvent) => void;
    onShellRequest: (request: ShellRequest) => Promise<unknown>;
    onInvokeSucceeded?: (cmd: string, args: unknown) => void;
    onFatal?: (reason: string) => void;
    log: (message: string) => void;
  }) {
    this.stagingRoot = deps.stagingRoot;
    this.onEvent = deps.onEvent;
    this.onShellRequest = deps.onShellRequest;
    this.onInvokeSucceeded = deps.onInvokeSucceeded;
    this.onFatal = deps.onFatal;
    this.log = deps.log;
  }

  private failAllPending(reason: string): void {
    for (const [, pending] of this.pendingInvokes) {
      pending.resolve({ ok: false, error: reason });
    }
    this.pendingInvokes.clear();
    for (const { file } of this.backupUploads.values()) file.dispose();
    this.backupUploads.clear();
    for (const [id, sink] of this.pendingProtocols) {
      this.deliverToHost({ kind: 'protocol-cancel', id });
      sink.fail(reason);
    }
    this.pendingProtocols.clear();
  }

  dispose(reason: string): void {
    this.isReady = false;
    this.queue = [];
    this.failAllPending(reason);
  }

  get readyState(): boolean {
    return this.isReady;
  }

  get pendingProtocolCount(): number {
    return this.pendingProtocols.size;
  }

  createTransport(): HostTransport {
    return {
      send: (message: HostToMain) => this.handleFromHost(message),
      protocolReady: (id) => this.pendingProtocols.get(id)?.ready() ?? false,
      onMessage: (listener: (message: unknown) => void) => {
        this.listeners.push(listener);
      },
      onClose: () => undefined,
      close: () => undefined,
    };
  }

  deliverHandshake(handshake: Handshake): void {
    this.deliverToHost(handshake);
  }

  private deliverToHost(message: MainToHostMessage): void {
    for (const listener of this.listeners) {
      listener(message);
    }
  }

  sendMessage(message: MainToHostMessage): void {
    if (!this.isReady) {
      this.queue.push(message);
      return;
    }
    this.deliverToHost(message);
  }

  invoke(
    req: { cmd: string; args: unknown; argsJson?: string; source: { window: string; webview: string; origin?: string }; headers?: Record<string, string> },
    pending: PendingInvoke,
  ): void {
    const id = `web-inv-${this.nextSeq++}`;
    const field = STAGED_INPUTS.get(req.cmd);
    const args = req.args as Record<string, unknown> | null;
    const source = field && args?.[field];
    let upload: { id: string; file: StagedFile } | undefined;
    if (field && typeof source === 'string' && source.startsWith(STAGED_PREFIX)) {
      try {
        const uploadId = stagedReferenceId(source.slice(STAGED_PREFIX.length));
        const consume = req.cmd === 'import_apkg_to_library' || req.cmd === 'plugin:manager|install';
        const file = openStagedUpload(this.stagingRoot, uploadId, consume ? 'take' : 'borrow');
        if (req.cmd === 'staged_upload_from_path') {
          // Drops have already streamed into this registry. Hand off the same receipt.
          file.dispose();
          pending.resolve({ ok: true, value: { uploadId, size: file.size() } });
          return;
        }
        upload = { id: uploadId, file };
        // Shell file commands percent-decode local paths before opening them.
        const shellRead = field === 'sourcePath' || (field === 'path' && !consume);
        req.args = { ...args, [field]: shellRead ? file.path().replaceAll('%', '%25') : file.path() };
        req.argsJson = JSON.stringify(req.args);
      } catch {
        pending.resolve({ ok: false, error: 'Invalid or expired staged upload' });
        return;
      }
    }
    // A quick ZIP validation failure can be signalled before the queue reply arrives.
    const earlyBackupResults = upload && req.cmd === 'data_governance_import_zip' ? new Map<string, string>() : undefined;
    this.pendingInvokes.set(id, {
      webview: pending.webview,
      ...(earlyBackupResults && { earlyBackupResults }),
      abandon: () => upload?.file.dispose(),
      resolve: (result) => {
        if (result.ok) {
          this.onInvokeSucceeded?.(req.cmd, req.args);
          if (upload && earlyBackupResults) {
            // The command only enqueues the job. Keep its input through the terminal event.
            const jobId = (result.value as { job_id?: unknown })?.job_id;
            if (typeof jobId === 'string') {
              const status = earlyBackupResults.get(jobId);
              if (!status) {
                this.backupUploads.set(jobId, upload);
                upload = undefined;
              } else if (status === 'completed') abortUpload(upload.id);
            }
          }
        }
        upload?.file.dispose();
        pending.resolve(result);
      },
    });
    this.sendMessage({
      kind: 'invoke',
      id,
      cmd: req.cmd,
      args: req.args,
      ...(req.argsJson !== undefined ? { argsJson: req.argsJson } : {}),
      source: req.source,
      ...(req.headers !== undefined ? { headers: req.headers } : {}),
    });
  }

  protocol(
    req: { scheme: string; url: string; method: string; headers: Record<string, string>; body?: Uint8Array },
    sink: HttpProtocolSink,
  ): () => void {
    const id = `web-proto-${this.nextSeq++}`;
    this.pendingProtocols.set(id, sink);
    this.sendMessage({
      kind: 'protocol',
      id,
      scheme: req.scheme,
      url: req.url,
      method: req.method,
      headers: req.headers,
      ...(req.body !== undefined ? { body: req.body } : {}),
    });
    let cancelled = false;
    return () => {
      if (cancelled) return;
      cancelled = true;
      if (this.pendingProtocols.delete(id)) {
        this.sendMessage({ kind: 'protocol-cancel', id });
      }
    };
  }

  abandonWebview(label: string, reason: 'window-closed' | 'reloaded'): void {
    for (const [id, pending] of this.pendingInvokes) {
      if (pending.webview === label) {
        this.pendingInvokes.delete(id);
        pending.abandon?.();
        this.sendMessage({ kind: 'abandon', id, reason });
      }
    }
  }

  private handleFromHost(message: HostToMain): void {
    switch (message.kind) {
      case 'ready': {
        this.isReady = true;
        const queued = this.queue;
        this.queue = [];
        for (const item of queued) this.deliverToHost(item);
        return;
      }
      case 'fatal': {
        this.log(`[web-host] fatal: ${message.message}${message.stack ? `\n${message.stack}` : ''}`);
        this.onFatal?.(message.message);
        this.failAllPending(message.message);
        return;
      }
      case 'result': {
        const pending = this.pendingInvokes.get(message.id);
        if (!pending) return;
        this.pendingInvokes.delete(message.id);
        if (message.ok) {
          pending.resolve({ ok: true, value: message.value, ...(message.json !== undefined ? { json: message.json } : {}) });
        } else {
          pending.resolve({ ok: false, error: message.error, ...(message.json !== undefined ? { json: message.json } : {}) });
        }
        return;
      }
      case 'event': {
        if (message.event === 'backup-job-progress') {
          const { job_id, status } = (message.payload ?? {}) as { job_id?: string; status?: string };
          if (job_id && (status === 'completed' || status === 'failed' || status === 'cancelled')) {
            const upload = this.backupUploads.get(job_id);
            if (upload) {
              this.backupUploads.delete(job_id);
              if (status === 'completed') abortUpload(upload.id);
              upload.file.dispose(); // Password retries can reuse a failed import until idle expiry.
            } else {
              for (const pending of this.pendingInvokes.values()) pending.earlyBackupResults?.set(job_id, status);
            }
          }
        }
        this.onEvent(message);
        return;
      }
      case 'shell-request': {
        void this.onShellRequest(message).then(
          (value) => this.deliverToHost({ kind: 'shell-result', id: message.id, ok: true, value: value ?? null }),
          (error: unknown) =>
            this.deliverToHost({
              kind: 'shell-result',
              id: message.id,
              ok: false,
              ...formatShellRequestError(error),
            }),
        );
        return;
      }
      case 'protocol-result': {
        const sink = this.pendingProtocols.get(message.id);
        if (!sink) return;
        if (message.final) this.pendingProtocols.delete(message.id);
        sink.head(message);
        return;
      }
      case 'protocol-chunk': {
        const sink = this.pendingProtocols.get(message.id);
        if (!sink) return;
        if (message.final) this.pendingProtocols.delete(message.id);
        sink.chunk(message);
        return;
      }
    }
  }
}

export interface WebHostGateway {
  readonly appDataDir: string;
  readonly config: EffectiveTauriConfig;
  readonly ready: Promise<void>;
  isReady(): boolean;
  isSafeMode(): boolean;
  setSafeMode(enabled: boolean): Promise<void>;
  attachWebSocket(ws: WebSocketConnection, localOffice?: boolean): void;
  handleProtocolHttp(
    scheme: string,
    rawPath: string,
    req: IncomingMessage,
    res: ServerResponse,
    extraQuery?: string,
    verifiedOrigin?: string,
  ): Promise<void>;
  handleStageUpload(fileName: string, req: IncomingMessage, res: ServerResponse): Promise<void>;
  handlePrepareSave(bodyJson: string, res: ServerResponse): Promise<void>;
  handleDownloadExport(exportId: string, res: ServerResponse): Promise<void>;
  pendingProtocolCount?(): number;
  shutdown(): Promise<void>;
}

export function createWebHostGateway(options: WebGatewayOptions): WebHostGateway {
  const repoRoot = resolve(options.repoRoot ?? process.cwd());
  const tauriDir = join(repoRoot, 'resources/app');
  const platform: ShellPlatform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
  const debug = options.debug ?? true;
  let runtimeSafeMode = options.safeMode ?? false;
  const log = options.log ?? ((msg: string) => process.stdout.write(`[dstu-web] ${msg}\n`));

  const config = loadTauriConfig(tauriDir, platform);
  const migrationsDir = process.env.DS_MIGRATIONS_DIR ?? join(tauriDir, 'migrations');
  process.env.DS_MIGRATIONS_DIR = migrationsDir;

  const appDataOverride = options.appDataDir ?? process.env.DS_APP_DATA_DIR;
  const pathEnv: PathEnvironment = {
    platform,
    env: { ...process.env },
    fallbackHome: homedir(),
    identifier: config.identifier,
    tempDir: tmpdir(),
    resourceDir: tauriDir,
    windowsKnownFolders: {},
  };
  const osResolved = resolveShellOsDirs(pathEnv, appDataOverride);
  const paths: PathResolver = osResolved.paths;
  const osDirs: ShellOsDirMap = osResolved.dirs;
  const resolvedAppDataDir = paths.appDataDir();
  if (resolvedAppDataDir === null) {
    throw new Error('cannot resolve WebUI appDataDir');
  }
  const appDataDir: string = resolvedAppDataDir;
  mkdirSync(appDataDir, { recursive: true });

  // 单实例排他锁必须早于任何数据库/暂存目录/租约的打开：第二个 host 进程
  // 一旦进到 `serveHost` 就会与前者并写同一个 SQLite 与同步租约。
  const instanceLockRecord: HostInstanceLockRecord = {
    pid: process.pid,
    role: 'web',
    startedAt: new Date().toISOString(),
    origin: options.localOrigin,
  };
  const instanceLockPath = acquireHostInstanceLock(appDataDir, instanceLockRecord);

  for (const [k, v] of Object.entries(hostPathEnv(osDirs, config.identifier))) {
    process.env[k] = v;
  }

  const userDataDir = join(appDataDir, '.web-userdata');
  const derived: DerivedScopes = deriveScopes(join(tauriDir, 'capabilities'), platform);
  const assetScope = fsScopeFromPatterns(paths, platform, config.assetScope.allow, config.assetScope.deny, userDataDir);
  const fsGlobal = fsScopeFromPatterns(paths, platform, derived.fsAllow, derived.fsDeny, userDataDir);
  const fsRuntime = new FsScope({ platform });

  const stagingRoot = join(stagingDir(paths.resolveDirectory(BaseDirectory.AppCache)), 'web');
  fsGlobal.forbidDirectory(stagingRoot, true);
  const privateUploads = new FsScope({ platform });
  privateUploads.forbidDirectory(stagingRoot, true);
  const exportsRoot = join(appDataDir, 'web-exports');
  mkdirSync(exportsRoot, { recursive: true });
  fsRuntime.allowDirectory(exportsRoot, true);
  assetScope.allowDirectory(exportsRoot, true);

  const runtime = new ShellRuntime({
    platform,
    debug,
    config,
    paths,
    assetScope,
    fsScope: fsRuntime,
    appVersion: config.version,
    localOrigin: options.localOrigin,
    userDataDir,
    log,
  });

  runtime.registerPlugin('event', eventPlugin());
  runtime.registerPlugin('path', createPurePathPlugin());
  runtime.registerPlugin('app', createPureAppPlugin());
  runtime.registerPlugin('resources', createPureResourcesPlugin());
  // Picker consumers such as wallpaper import use plugin-fs directly. Resolve only
  // the source of a read or copy, leaving destination and command ACL checks intact.
  const files = fsPlugin({ global: fsGlobal, runtime: fsRuntime });
  for (const command of ['read_file', 'read_text_file', 'copy_file', 'stat', 'exists']) {
    const original = files[command]!;
    const key = command === 'copy_file' ? 'fromPath' : 'path';
    files[command] = async (input, ctx) => {
      const source = raw(input, key);
      if (typeof source !== 'string' || !source.startsWith(STAGED_PREFIX)) return original(input, ctx);
      const file = openStagedUpload(stagingRoot, stagedReferenceId(source.slice(STAGED_PREFIX.length)));
      try {
        const scope = new class extends FsScope {
          override isAllowed(value: string) { return value === file.path() || fsGlobal.isAllowed(value); }
          override isForbidden(value: string) { return value !== file.path() && fsGlobal.isForbidden(value); }
        }({ platform });
        const handler = fsPlugin({ global: scope, runtime: fsRuntime })[command]!;
        return await handler({ ...input, json: { ...input.json as object, [key]: file.path() } }, ctx);
      } finally {
        file.dispose();
      }
    };
  }
  runtime.registerPlugin('fs', files);
  runtime.registerPlugin('http', httpPlugin({ allow: derived.httpAllow, deny: derived.httpDeny }));
  runtime.registerPlugin('notification', createNoopNotificationPlugin());
  runtime.registerPlugin('updater', createNoopUpdaterPlugin());
  runtime.registerPlugin('global-shortcut', createNoopShortcutPlugin());
  let shuttingDown = false;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let restartInFlight: Promise<void> | null = null;
  const scheduleHostRestart = () => {
    if (shuttingDown || restartTimer !== null) return;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      void restartHost();
    }, 20);
    restartTimer.unref?.();
  };
  runtime.registerPlugin('process', createWebProcessPlugin(scheduleHostRestart));

  let pluginUi = new PluginUiRegistry(runtimeSafeMode);
  const pluginFiles = createPluginFileResolver(join(appDataDir, 'plugins'));

  // Multi-tab multiplexer backing the canonical `'main'` ShellWindow
  const tabs = new Map<string, ConnectedTab>();
  let tabSeq = 1;
  let startupReadyMarked = false;

  // Host errors and backup audits may include a source path, sometimes in nested JSON.
  const privatePaths = new Set<string>();
  let prefix = stagingRoot + sep;
  for (let depth = 0; depth < 3; depth++) {
    privatePaths.add(prefix);
    prefix = JSON.stringify(prefix).slice(1, -1);
  }
  const sendToTab = (tab: ConnectedTab, message: MainToRenderer) => {
    if (!tab.ws.open) return;
    let wire = encodeMainMessage(message);
    if (typeof wire === 'string' && wire.includes('staged_uploads')) {
      for (const root of privatePaths) wire = wire.replaceAll(root, '[staged]/');
      wire = wire.replace(/\[staged\]\/[a-f0-9]{32}\.part/g, '[staged]');
    }
    tab.ws.send(wire);
  };

  const dispatchFromRuntimeToTabs = (message: MainToRenderer, sourceTab?: ConnectedTab) => {
    if (sourceTab) {
      sendToTab(sourceTab, message);
      return;
    }
    switch (message.type) {
      case 'result':
      case 'listen-js':
      case 'emit-js':
      case 'callback':
      case 'channel': {
        // Tab-local messages must never be broadcast if their webview has gone away.
        return;
      }
      default: {
        for (const tab of tabs.values()) sendToTab(tab, message);
      }
    }
  };

  const virtualMainWindow = {
    label: 'main',
    webContents: {
      id: 1,
      isDestroyed: () => false,
      getURL: () => `${options.localOrigin}/`,
      send: (_channel: string, message: MainToRenderer) => dispatchFromRuntimeToTabs(message),
    },
    browserWindow: {
      isDestroyed: () => false,
      isFocused: () => tabs.size > 0,
      isVisible: () => tabs.size > 0,
      isMinimized: () => false,
      setVibrancy: () => undefined,
    },
  };

  runtime.windows = {
    get: (label: string) => {
      if (label === 'main') return virtualMainWindow as never;
      const tab = tabs.get(label);
      if (!tab) return undefined;
      return {
        ...virtualMainWindow,
        webContents: {
          ...virtualMainWindow.webContents,
          isDestroyed: () => !tab.ws.open,
          send: (_channel: string, message: MainToRenderer) => dispatchFromRuntimeToTabs(message, tab),
        },
      } as never;
    },
    labels: () => ['main', ...tabs.keys()],
    listWindows: () => [{ label: 'main', focused: tabs.size > 0, visible: tabs.size > 0, minimized: false }],
    getMainWindow: () => ({ label: 'main', focused: tabs.size > 0, visible: tabs.size > 0, minimized: false }),
    byWebContents: () => undefined,
  } as never;

  const withId = (base: string | null) => (base === null ? null : join(base, config.identifier));

  const CDP_URL_SETTING_KEY = 'desktop.workbenchBrowserCdpUrl';
  const CDP_SETTING_TIMEOUT_MS = 1_500;
  let activeBridge!: InProcessHostBridge;
  let activeSession!: HostSession;

  const invokeHostCommand = (cmd: string, args: unknown): Promise<unknown> =>
    new Promise<unknown>((resolveInvoke, rejectInvoke) => {
      if (!activeBridge) {
        rejectInvoke(new Error('WebUI Host bridge is not initialized'));
        return;
      }
      activeBridge.invoke(
        { cmd, args, source: { window: 'main', webview: 'main' } },
        {
          webview: 'main',
          resolve: (result) => {
            if (result.ok) {
              resolveInvoke(result.value);
              return;
            }
            const error = result.error;
            rejectInvoke(
              new Error(typeof error === 'string' ? error : error === undefined ? 'Host command failed' : JSON.stringify(error)),
            );
          },
        },
      );
    });

  const resolveConfiguredCdpUrl = async (): Promise<string | null> => {
    if (!activeBridge || !activeBridge.readyState) return null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const value = await Promise.race([
        invokeHostCommand('get_setting', { key: CDP_URL_SETTING_KEY }).catch((error: unknown) => {
          log(
            `[web-browser] failed to read ${CDP_URL_SETTING_KEY}: ${error instanceof Error ? error.message : String(error)}`,
          );
          return null;
        }),
        new Promise<null>((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout(null), CDP_SETTING_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      if (typeof value !== 'string') return null;
      const trimmed = value.trim();
      return trimmed !== '' ? trimmed : null;
    } catch (error) {
      log(
        `[web-browser] failed to read ${CDP_URL_SETTING_KEY}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  // Directed screencast & surface lifecycle routing keyed by WebSocket tab id -> subscribed browserSessionIds.
  const screencastSubscriptions = new Map<string, Set<string>>();

  const emitBrowserSessionEvent = (
    eventName: string,
    payload: unknown,
    browserSessionId?: string,
  ): void => {
    const serialized = JSON.stringify(payload);
    if (typeof browserSessionId === 'string' && browserSessionId !== '') {
      let hasAnySubscriber = false;
      for (const subscribed of screencastSubscriptions.values()) {
        if (subscribed.size > 0) {
          hasAnySubscriber = true;
          break;
        }
      }
      if (hasAnySubscriber) {
        for (const [tabId, subscribed] of screencastSubscriptions.entries()) {
          if (subscribed.has(browserSessionId) || subscribed.has('*')) {
            runtime.emitTo({ kind: 'Webview', label: tabId }, eventName, serialized);
          }
        }
        return;
      }
    }
    runtime.emitTo({ kind: 'Any' }, eventName, serialized);
  };

  const browserBridge = new WebBrowserBridge({
    profileRootDir: join(appDataDir, 'browser-remote-profile'),
    resolveConfiguredCdpUrl,
    onScreencastFrame: (frame) => {
      emitBrowserSessionEvent('browser:screencast-frame', frame, frame.browserSessionId);
    },
    onSurfaceDisconnected: (payload) => {
      emitBrowserSessionEvent(BROWSER_SURFACE_DISCONNECTED_EVENT, payload, payload.browserSessionId);
    },
    onSurfaceReconnected: (payload) => {
      emitBrowserSessionEvent(BROWSER_SURFACE_RECONNECTED_EVENT, payload, payload.browserSessionId);
    },
    onNativeEvent: (event, payload) => {
      runtime.sendNativeEvent(
        event,
        payload,
        { window: 'main', webview: 'browser-content' },
        { kind: 'App' },
      );
    },
    log,
  });

  const handleWebShellRequest = async (request: ShellRequest): Promise<unknown> => {
    const args = (request.args ?? {}) as Record<string, unknown>;
    if (request.op === 'app.fullVersion') return getAppVersion();
    if (request.op === 'app.startupReady') {
      startupReadyMarked = true;
      return null;
    }
    if (request.op === 'app.migrationsDir') return migrationsDir;
    if (request.op === 'window.listWindows') return [{ label: 'main', focused: tabs.size > 0, visible: tabs.size > 0, minimized: false }];
    if (request.op === 'window.getMainWindow') return { label: 'main', focused: tabs.size > 0, visible: tabs.size > 0, minimized: false };
    if (request.op === 'app.mainWindowActive') return tabs.size > 0;
    if (request.op === 'app.dataDirs') {
      return {
        data: appDataDir,
        localData: withId(osDirs.dataLocal),
        cache: withId(osDirs.cache),
        dataLocalDir: osDirs.dataLocal,
      };
    }
    if (
      request.op === 'window.setVibrancy' ||
      request.op === 'window.setAppearance' ||
      request.op === 'window.syncTitlebarSidebarMaterial'
    ) {
      return request.op === 'window.setVibrancy' ? false : null;
    }
    if (request.op === 'app.pdfStreamAllowedDirs') {
      return streamDirectories(paths, [appDataDir, exportsRoot, withId(osDirs.dataLocal), withId(osDirs.cache)]);
    }
    if (request.op.startsWith('browser.')) {
      return browserBridge.handleShellRequest(request.op, args);
    }
    const windowLabel = typeof args.__window === 'string' ? args.__window : 'main';
    const builtin = runtime.runBuiltin(
      resolveShellOp(request.op),
      { json: args, raw: null, headers: {} },
      { runtime, windowLabel, webviewLabel: windowLabel },
    );
    if (builtin === undefined) {
      throw new Error(`unknown shell op in WebUI: ${request.op}`);
    }
    try {
      return await builtin;
    } catch (error) {
      if (error instanceof ShellCommandError) {
        throw new Error(typeof error.value === 'string' ? error.value : JSON.stringify(error.value));
      }
      throw error;
    }
  };

  const parseEventPayload = (event: BackendEvent): unknown => {
    if (event.payload !== undefined) return event.payload;
    if (event.payloadJson !== undefined) return JSON.parse(event.payloadJson);
    return undefined;
  };

  const syncPluginUiFromEvent = (event: BackendEvent): void => {
    if (event.event === 'host://ui-manifest') {
      try {
        pluginUi.update(parseEventPayload(event));
      } catch (error) {
        pluginUi.invalidate();
        log(`[web-host] invalid UI manifest: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (event.event === 'host://ui-manifest-v2') {
      try {
        const payload = parseEventPayload(event) as { version?: unknown; plugins?: unknown } | null;
        if (payload && typeof payload === 'object' && payload.version === 2 && Array.isArray(payload.plugins)) {
          const community = payload.plugins
            .filter((item): item is { id: string; origin: string; file: string; version?: string } =>
              typeof item === 'object' &&
              item !== null &&
              (item as { origin?: unknown }).origin === 'community' &&
              typeof (item as { id?: unknown }).id === 'string' &&
              typeof (item as { file?: unknown }).file === 'string' &&
              (item as { file: string }).file.length > 0,
            )
            .map((item) => ({
              id: item.id,
              file: item.file,
              ...(typeof item.version === 'string' ? { version: item.version } : {}),
            }));
          pluginUi.update(community);
        } else {
          pluginUi.invalidate();
        }
      } catch (error) {
        pluginUi.invalidate();
        log(`[web-host] invalid UI manifest v2: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };

  const hostEntry = join(repoRoot, 'host', 'kernel', 'main.ts');

  const startHostSession = () => {
    const bridge = new InProcessHostBridge({
      stagingRoot,
      onEvent: (event) => {
        syncPluginUiFromEvent(event);
        if (event.event === 'acr:bridge-request') {
          const matchedListeners = runtime.listeners.collect(
            event.event,
            emitToFilter(event.target),
            runtime.windows.labels(),
          );
          let hasActiveListener = false;
          for (const [label] of matchedListeners) {
            if (label === 'main') {
              for (const tab of tabs.values()) {
                if (tab.ws.open) {
                  hasActiveListener = true;
                  break;
                }
              }
            } else if (tabs.get(label)?.ws.open) {
              hasActiveListener = true;
            }
            if (hasActiveListener) break;
          }
          if (!hasActiveListener) {
            let reqPayload: Record<string, unknown> | null = null;
            if (event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)) {
              reqPayload = event.payload as Record<string, unknown>;
            } else if (typeof event.payloadJson === 'string') {
              try {
                const parsed = JSON.parse(event.payloadJson) as unknown;
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  reqPayload = parsed as Record<string, unknown>;
                }
              } catch (err) {
                void err;
                reqPayload = null;
              }
            }
            if (
              reqPayload &&
              typeof reqPayload.correlationId === 'string' &&
              typeof reqPayload.bridgeToken === 'string'
            ) {
              const corrId = reqPayload.correlationId;
              const token = reqPayload.bridgeToken;
              const isProbe = reqPayload.command === 'probe';
              queueMicrotask(() => {
                if (bridge !== activeBridge || !bridge.readyState) return;
                bridge.sendMessage({
                  kind: 'frontend-event',
                  event: `acr:bridge-response:${corrId}`,
                  payload: isProbe
                    ? {
                        correlationId: corrId,
                        bridgeToken: token,
                        ok: true,
                        data: { state: 'closed', windowId: null },
                      }
                    : {
                        correlationId: corrId,
                        bridgeToken: token,
                        ok: false,
                        error: 'NO_FRONTEND_BRIDGE: no active WebUI tab is listening for ACR bridge requests',
                      },
                  target: { kind: 'Any' },
                  source: { window: 'main', webview: 'main' },
                });
              });
              return;
            }
          }
        }
        const payloadJson =
          event.payloadJson !== undefined
            ? event.payloadJson
            : (() => {
                try {
                  return JSON.stringify(event.payload ?? null);
                } catch (error) {
                  log(`[web-host] dropped non-JSON event "${event.event}": ${String(error)}`);
                  return null;
                }
              })();
        if (payloadJson !== null) {
          runtime.emitTo(event.target, event.event, payloadJson);
        }
      },
      onShellRequest: handleWebShellRequest,
      onInvokeSucceeded: (cmd, args) => {
        if (
          (cmd === 'save_setting' || cmd === 'delete_setting') &&
          args !== null &&
          typeof args === 'object' &&
          !Array.isArray(args) &&
          (args as Record<string, unknown>).key === CDP_URL_SETTING_KEY
        ) {
          void browserBridge.invalidateSurface();
        }
      },
      onFatal: () => {
        pluginUi.invalidate();
      },
      log,
    });
    activeBridge = bridge;
    runtime.host = bridge as never;

    const hostProfile = resolveHostProfile({
      safeMode: runtimeSafeMode,
      override: process.env.DS_HOST_PROFILE,
      appDataDir,
      hostEntry,
      exists: existsSync,
    });

    const session = serveHost(bridge.createTransport(), {
      acl: (app) => CapabilityAcl.fromDirectory(app.platform, tauriDir),
      profile: hostProfile,
      contracts: () => ContractSet.fromDirectory(join(repoRoot, 'contracts', 'ipc')),
      configOverrides: envConfigOverrides(process.env),
      hostCallCaller: hostCallCallerMode(process.env),
      ...(runtimeSafeMode ? { safeMode: true } : {}),
      exit: (code) => {
        log(`[web-host] host session exited with code ${code}`);
      },
    });
    activeSession = session;

    bridge.deliverHandshake({
      kind: 'handshake',
      protocol: HOST_PROTOCOL_VERSION,
      appDataDir,
      appVersion: config.version,
      platform,
      debug,
      profile: hostProfile,
    });

    return { bridge, session };
  };

  const syncHostStateAfterRestart = async (): Promise<void> => {
    const withTimeout = <T>(promise: Promise<T>, label: string): Promise<T | undefined> =>
      Promise.race([
        promise.catch((error) => {
          log(`[web-host] post-restart ${label} skipped: ${error instanceof Error ? error.message : String(error)}`);
          return undefined;
        }),
        new Promise<undefined>((resolveTimeout) => {
          const timer = setTimeout(() => resolveTimeout(undefined), 1500);
          timer.unref?.();
        }),
      ]);

    const [manifestV2, degraded] = await Promise.all([
      withTimeout(invokeHostCommand('plugin:ui|manifest', { version: 2 }), 'plugin:ui|manifest'),
      withTimeout(invokeHostCommand('plugin:host|status', {}), 'plugin:host|status'),
    ]);

    if (manifestV2 !== undefined) {
      if (Array.isArray(manifestV2)) {
        try {
          pluginUi.update(manifestV2);
        } catch {
          pluginUi.invalidate();
        }
        runtime.emitTo({ kind: 'Any' }, 'host://ui-manifest', JSON.stringify(manifestV2));
      } else if (
        typeof manifestV2 === 'object' &&
        manifestV2 !== null &&
        (manifestV2 as { version?: unknown }).version === 2 &&
        Array.isArray((manifestV2 as { plugins?: unknown }).plugins)
      ) {
        const v2 = manifestV2 as { plugins: Array<{ id: string; origin?: string; file?: string; version?: string }> };
        const community = v2.plugins
          .filter((p) => p.origin === 'community' && typeof p.file === 'string' && p.file.length > 0)
          .map((p) => ({
            id: p.id,
            file: p.file!,
            ...(typeof p.version === 'string' ? { version: p.version } : {}),
          }));
        try {
          pluginUi.update(community);
        } catch {
          pluginUi.invalidate();
        }
        runtime.emitTo({ kind: 'Any' }, 'host://ui-manifest', JSON.stringify(community));
        runtime.emitTo({ kind: 'Any' }, 'host://ui-manifest-v2', JSON.stringify(manifestV2));
      }
    }

    if (Array.isArray(degraded)) {
      runtime.emitTo({ kind: 'Any' }, 'host://plugins-degraded', JSON.stringify(degraded));
    }
  };

  async function restartHost(): Promise<void> {
    if (shuttingDown) return;
    if (restartInFlight) return restartInFlight;
    restartInFlight = (async () => {
      log('[web-host] restarting Host session in-process...');
      pluginUi.invalidate();
      await browserBridge.dispose();
      const previousBridge = activeBridge;
      const previousSession = activeSession;
      previousBridge.dispose('WebUI Host restarting');
      await previousSession.shutdown();
      if (shuttingDown) return;

      const next = startHostSession();
      const rt = await next.session.ready;
      if (!rt) throw new Error('WebUI Host failed to become ready after restart');
      if (shuttingDown) return;
      reassertHostInstanceLock(instanceLockPath, appDataDir, instanceLockRecord);
      await syncHostStateAfterRestart();
      if (!shuttingDown) {
        runtime.emitTo({ kind: 'Any' }, 'host://webui-reload', JSON.stringify({ reason: 'process-restart' }));
      }
      log('[web-host] Host session restarted');
    })()
      .catch((error) => {
        log(`[web-host] Host restart failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        // Also retire the previous session if the replacement failed partway through.
        // A suspended page may receive the reload notification late. Its socket
        // must never forward another command into the newly restored library.
        for (const tab of tabs.values()) {
          if (tab.retired) continue;
          tab.retired = true;
          screencastSubscriptions.delete(tab.id);
          runtime.webviewGone(tab.id, 'window-closed');
        }
        restartInFlight = null;
      });
    return restartInFlight;
  }

  const initial = startHostSession();
  const ready = initial.session.ready.then((rt) => {
    if (!rt) throw new Error('WebUI Host failed to become ready');
    // 首次启动的 legacy 根目录迁移会把锁文件搬进 slots/slotA，这里在 Host 真正可用后补回。
    reassertHostInstanceLock(instanceLockPath, appDataDir, instanceLockRecord);
    log(`[web-host] ready (appDataDir=${appDataDir}, startupGate=${startupReadyMarked})`);
  });

  const stopUploadSweep = startStagedUploadSweep(stagingRoot);
  const preparedExports = new Map<string, PreparedExport>();

  const gcPreparedExports = async () => {
    const now = Date.now();
    const expired: Promise<void>[] = [];
    for (const [id, item] of preparedExports) {
      if (item.expiresAt <= now) {
        preparedExports.delete(id);
        expired.push(rm(join(exportsRoot, id), { recursive: true, force: true }).catch((error: unknown) => {
          log(`[web-host] cannot remove expired export ${id}: ${String(error)}`);
        }));
      }
    }
    await Promise.all(expired);
  };

  return {
    appDataDir,
    config,
    ready,
    isReady() {
      return activeBridge.readyState;
    },
    isSafeMode() {
      return runtimeSafeMode;
    },
    async setSafeMode(enabled: boolean) {
      const next = Boolean(enabled);
      if (shuttingDown) return;
      while (restartInFlight !== null) {
        await restartInFlight;
      }
      if (runtimeSafeMode === next) return;
      runtimeSafeMode = next;
      pluginUi = new PluginUiRegistry(runtimeSafeMode);
      await restartHost();
    },
    attachWebSocket(ws: WebSocketConnection, localOffice = false) {
      if (restartInFlight || shuttingDown) {
        ws.close(1012, 'Host restarting');
        return;
      }
      const tab: ConnectedTab = {
        id: `web-${tabSeq++}`,
        ws,
        retired: false,
      };
      tabs.set(tab.id, tab);

      ws.onMessage((rawFrame) => {
        let decoded: unknown;
        try {
          decoded = decodeRendererMessage(rawFrame);
        } catch (error) {
          log(`[ws:${tab.id}] malformed wire frame: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        if (!tab.retired && !restartInFlight && typeof decoded === 'object' && decoded !== null && !Array.isArray(decoded)) {
          const ctrl = decoded as Record<string, unknown>;
          if (ctrl.type === 'browser:screencast-subscribe') {
            const sid = typeof ctrl.browserSessionId === 'string' && ctrl.browserSessionId.trim() !== ''
              ? ctrl.browserSessionId.trim()
              : '*';
            let set = screencastSubscriptions.get(tab.id);
            if (!set) {
              set = new Set<string>();
              screencastSubscriptions.set(tab.id, set);
            }
            set.add(sid);
            return;
          }
          if (ctrl.type === 'browser:screencast-unsubscribe') {
            const sid = typeof ctrl.browserSessionId === 'string' ? ctrl.browserSessionId.trim() : '';
            if (sid === '') {
              screencastSubscriptions.delete(tab.id);
            } else {
              const set = screencastSubscriptions.get(tab.id);
              set?.delete(sid);
              if (set && set.size === 0) screencastSubscriptions.delete(tab.id);
            }
            return;
          }
          if (ctrl.type === 'browser:screencast-ack') {
            const frameSeq = typeof ctrl.frameSeq === 'number' && Number.isFinite(ctrl.frameSeq)
              ? ctrl.frameSeq
              : NaN;
            const sid = typeof ctrl.browserSessionId === 'string' && ctrl.browserSessionId.trim() !== ''
              ? ctrl.browserSessionId.trim()
              : undefined;
            if (Number.isFinite(frameSeq)) {
              browserBridge.ackScreencastFrame(frameSeq, sid);
            }
            return;
          }
        }
        const checked = checkRendererMessage(decoded, MAX_LOCAL_INVOKE_PAYLOAD);
        if (!checked.ok) {
          log(`[ws:${tab.id}] rejected renderer message: ${checked.reason}`);
          if (checked.reply !== null) {
            sendToTab(tab, {
              type: 'result',
              callbackId: checked.reply.error,
              otherId: checked.reply.callback,
              body: ShellRuntime.encodeBody(`invalid IPC message: ${checked.reason}`),
            });
          }
          return;
        }
        const msg = checked.message;
        if (msg.type === 'invoke') {
          if (tab.retired || restartInFlight) {
            sendToTab(tab, {
              type: 'result',
              callbackId: msg.error,
              otherId: msg.callback,
              body: ShellRuntime.encodeBody('WebUI Host restarted. Reload this page before retrying.'),
            });
            return;
          }
          if (msg.cmd === 'office_document') {
            if (!localOffice) {
              sendToTab(tab, {
                type: 'result', callbackId: msg.error, otherId: msg.callback,
                body: ShellRuntime.encodeBody('Office preview requires a local connection.'),
              });
              return;
            }
            // Never take the document owner from a renderer-supplied IPC header.
            msg.headers = { 'x-dstu-office-client': tab.id };
          }
          // Keep the canonical main capability identity, but give each connection its own
          // resource/pending-invoke domain and reply route (callback ids are tab-local).
          runtime.handleWebviewInvoke(virtualMainWindow as never, tab.id, msg, `${options.localOrigin}/`, 'main');
        } else if (msg.type === 'drag-drop') {
          // A drop frame must never grant filesystem or asset access.
          log(`[ws:${tab.id}] ignored client drag-drop frame`);
        }
      });

      ws.onClose(() => {
        screencastSubscriptions.delete(tab.id);
        tabs.delete(tab.id);
        if (!tab.retired) {
          runtime.webviewGone(tab.id, 'window-closed');
          // Release only this connection's documents, never another main window's resources.
          if (localOffice) activeBridge.sendMessage({
            kind: 'window', ref: { window: tab.id, webview: tab.id }, state: 'destroyed',
          });
        }
      });
    },

    async handleProtocolHttp(
      scheme: string,
      rawPath: string,
      req: IncomingMessage,
      res: ServerResponse,
      extraQuery = '',
      verifiedOrigin = options.localOrigin,
    ): Promise<void> {
      const method = req.method ?? 'GET';
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }

      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers[k.toLowerCase()] = v;
        else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(', ');
      }

      if (scheme === 'ds-plugin') {
        const trimmed = rawPath.replace(/^\/+/, '');
        const pluginUrl = `ds-plugin://${trimmed}${extraQuery ? `?${extraQuery}` : ''}`;
        let request: Request;
        try {
          request = new Request(pluginUrl, { method });
        } catch (error) {
          res.writeHead(400, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(`invalid ds-plugin URL: ${error instanceof Error ? error.message : String(error)}\n`);
          return;
        }
        const response = await servePluginUiRequest(
          request,
          pluginUi,
          () => invokeHostCommand('plugin:ui|manifest', {}),
          pluginFiles,
        );
        const outHeaders: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          outHeaders[key] = value;
        });
        res.writeHead(response.status, outHeaders);
        if (method === 'HEAD' || response.body === null) {
          res.end();
          return;
        }
        res.end(Buffer.from(await response.arrayBuffer()));
        return;
      }

      // 额外查询串（`mime=` / `qn=` 等）必须留在 pathname 之外：客户端把 `?mime=` 拼到
      // `?path=` 后面，路径里带 `?` 会让 realpath 找不到文件，媒体类型覆盖也失效。
      const encodedTarget = encodeURIComponent(rawPath);
      const protocolUrl = `${scheme}://localhost/${encodedTarget}${extraQuery ? `?${extraQuery}` : ''}`;

      // Only the HTTP entry point can supply a different, validated public origin.
      const responseOrigin = headers.origin === verifiedOrigin ? verifiedOrigin : options.localOrigin;
      const staged = rawPath.startsWith(STAGED_PREFIX);
      const fileProtocol = scheme === 'asset' || scheme === 'pdfstream' || scheme === 'filestream';
      if (fileProtocol && !staged && privateUploads.isForbidden(rawPath)) {
        res.writeHead(403, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (scheme === 'asset' || (staged && fileProtocol)) {
        let file: StagedFile | undefined;
        let scope = assetScope;
        let url = protocolUrl;
        if (staged) {
          try {
            file = openStagedUpload(stagingRoot, stagedReferenceId(rawPath.slice(STAGED_PREFIX.length)));
          } catch {
            res.writeHead(403, { 'Cache-Control': 'no-store' });
            res.end();
            return;
          }
          // The receipt authorizes this request alone. Never widen either shared scope.
          scope = new FsScope({ platform });
          scope.allowFile(file.path());
          url = `asset://localhost/${encodeURIComponent(file.path())}`;
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
          res.setHeader('X-Content-Type-Options', 'nosniff');
        }
        try {
          const result = await assetResponse({ url, method, headers }, scope, responseOrigin, platform);
          res.writeHead(result.status, result.headers);
          if (method === 'HEAD' || result.body === null || (file && result.status >= 400)) {
            if (result.body instanceof ReadableStream) await result.body.cancel();
            res.end();
            return;
          }
          if (result.body instanceof Uint8Array) {
            res.end(Buffer.from(result.body));
            return;
          }
          const nodeStream = Readable.fromWeb(result.body as import('node:stream/web').ReadableStream);
          await pipeline(nodeStream, res).catch(() => undefined);
        } finally {
          file?.dispose();
        }
        return;
      }

      if (scheme === 'pdfstream' || scheme === 'filestream' || scheme === 'bilistream') {
        await new Promise<void>((resolveDone) => {
          if (req.aborted || res.destroyed) return resolveDone();
          let settled = false;
          let resume: ((ready: boolean) => void) | undefined;
          let cancelProtocol: (() => void) | undefined;
          const onDrain = () => {
            const resolve = resume;
            resume = undefined;
            resolve?.(true);
          };
          const settle = () => {
            if (settled) return;
            settled = true;
            req.off('aborted', abort);
            res.off('close', abort);
            res.off('error', abort);
            res.off('drain', onDrain);
            resume?.(false);
            resolveDone();
          };
          const abort = () => {
            cancelProtocol?.();
            settle();
          };
          req.once('aborted', abort);
          res.once('close', abort);
          res.once('error', abort);
          const write = (body: Uint8Array, final: boolean) => {
            if (settled) return;
            if (res.destroyed || res.writableEnded) return abort();
            if (method === 'HEAD' || final) {
              // Final replies already own the bytes. Avoid copying an entire large range.
              if (method === 'HEAD') res.end();
              else res.end(body);
              if (!final) cancelProtocol?.();
              settle();
            } else if (body.byteLength > 0) {
              // Streaming producers can reuse the same backing buffer on their next pull.
              res.write(Buffer.from(body));
            }
          };
          cancelProtocol = activeBridge.protocol(
            { scheme, url: protocolUrl, method, headers },
            {
              ready() {
                if (settled || res.destroyed || res.writableEnded) return false;
                if (!res.writableNeedDrain) return true;
                return new Promise<boolean>((resolve) => {
                  resume = resolve;
                  res.once('drain', onDrain);
                });
              },
              head(response) {
                if (scheme === 'filestream' || scheme === 'pdfstream') {
                  response.headers['Access-Control-Allow-Origin'] = responseOrigin;
                }
                res.writeHead(response.status, response.headers);
                write(response.body, response.final);
              },
              chunk(chunk) {
                if (chunk.error) {
                  res.destroy(new Error(chunk.error));
                  settle();
                  return;
                }
                write(chunk.body, chunk.final);
              },
              fail(message) {
                if (!res.headersSent && !res.destroyed) {
                  res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
                  res.end(message);
                } else if (!res.writableEnded) {
                  res.destroy(new Error(message));
                }
                settle();
              },
            },
          );
          if (settled || req.aborted || res.destroyed) abort();
        });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Unsupported protocol scheme: ${scheme}`);
    },

    async handleStageUpload(fileName: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
      const { fileName: safeName } = prepareWebFileName(fileName);
      const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
      const type = req.headers?.['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
      const mediaType = !type || type === 'application/octet-stream' || type === 'application/ogg' || /^(audio|video)\//.test(type);
      const nameLimit = mediaType ? maxBytesForName(safeName) : STAGED_UPLOAD_MAX_BYTES;
      let limit = Math.min(nameLimit, options.maxStageUploadBytes ?? nameLimit);
      let uploadId: string | undefined;
      try {
        const declared = Number(req.headers?.['content-length']);
        if (declared > limit) throw new StagedUploadTooLarge();
        // Do not destroy the request socket on an early iterator return: send the 413 first.
        const reader = req.iterator({ destroyOnReturn: false });
        let stream: AsyncIterable<Uint8Array> = reader;
        if (limit > STAGED_UPLOAD_MAX_BYTES) {
          const probe = await probeMedia(reader);
          stream = probe.stream;
          if (!probe.isMedia) limit = STAGED_UPLOAD_MAX_BYTES;
          if (declared > limit) {
            await reader.return?.();
            throw new StagedUploadTooLarge();
          }
        }
        const result = await stageFromReader(stagingRoot, safeName, stream, limit, { preserveName: true });
        uploadId = result.uploadId;
        if (shuttingDown || req.aborted || res.destroyed) {
          abortUpload(uploadId);
          return;
        }
        res.once('close', () => {
          if (!res.writableFinished) abortUpload(result.uploadId);
        });
        res.writeHead(200, headers);
        res.end(JSON.stringify({ stagedUploadId: uploadId }));
      } catch (error) {
        if (uploadId) abortUpload(uploadId);
        if (res.headersSent || res.writableEnded || res.destroyed) return;
        const tooLarge = error instanceof StagedUploadTooLarge;
        const code = errorCode(error) ?? errorCode(error instanceof Error ? error.cause : undefined);
        const message = tooLarge ? `File exceeds ${limit} bytes limit`
          : code === 'ENOSPC' || code === 'EDQUOT' ? 'No space left on device' : 'File upload failed';
        res.writeHead(tooLarge ? 413 : 500, { ...headers, Connection: 'close' });
        res.end(JSON.stringify({ error: message }));
      }
    },

    async handlePrepareSave(bodyJson: string, res: ServerResponse): Promise<void> {
      await gcPreparedExports();
      let parsed: { defaultPath?: unknown } = {};
      if (bodyJson.trim() !== '') {
        try {
          const value = JSON.parse(bodyJson) as unknown;
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object');
          parsed = value as { defaultPath?: unknown };
        } catch (error) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}` }));
          return;
        }
      }
      const rawDefault = typeof parsed.defaultPath === 'string' ? parsed.defaultPath : 'export.bin';
      const { fileName, contentDisposition } = prepareWebFileName(rawDefault);
      const exportId = randomUUID();
      const slotDir = join(exportsRoot, exportId);
      await mkdir(slotDir, { recursive: true });
      const targetPath = join(slotDir, fileName);

      fsRuntime.allowFile(targetPath);
      assetScope.allowFile(targetPath);
      preparedExports.set(exportId, {
        path: targetPath,
        contentDisposition,
        expiresAt: Date.now() + EXPORT_TTL_MS,
      });

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ path: targetPath, exportId, fileName }));
    },

    async handleDownloadExport(exportId: string, res: ServerResponse): Promise<void> {
      await gcPreparedExports();
      const entry = preparedExports.get(exportId);
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Export token not found or expired');
        return;
      }
      const normalizedRoot = exportsRoot.endsWith(sep) ? exportsRoot : exportsRoot + sep;
      if (!resolve(entry.path).startsWith(normalizedRoot)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden export path');
        return;
      }
      let info;
      try {
        info = await stat(entry.path);
      } catch (error) {
        void error;
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Exported file not yet written');
        return;
      }
      if (!info.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Export target is not a file');
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(info.size),
        'Content-Disposition': entry.contentDisposition,
        'Cache-Control': 'no-store',
      });
      await pipeline(createReadStream(entry.path), res).catch(() => undefined);
    },

    pendingProtocolCount(): number {
      return activeBridge.pendingProtocolCount;
    },

    async shutdown(): Promise<void> {
      shuttingDown = true;
      if (restartTimer !== null) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      try {
        for (const tab of tabs.values()) {
          tab.ws.close(1001, 'Server shutting down');
        }
        tabs.clear();
        activeBridge.dispose('WebUI gateway shutting down');
        if (restartInFlight) await restartInFlight;
        await browserBridge.dispose();
        await activeSession.shutdown();
      } finally {
        stopUploadSweep();
        releaseHostInstanceLock(instanceLockPath, instanceLockRecord, log);
      }
    },
  };
}

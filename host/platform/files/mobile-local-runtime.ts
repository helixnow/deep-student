import type { LocalFs as ProviderFiles } from '../../plugins/sync-providers/src/local-fs.ts';
import { handleZipSink } from '../../plugins/sync-providers/src/local-fs.ts';
import { ZipWriter } from '../zip/core/index.ts';
import { enclosedZipPath, zipUnixMode } from '../zip/core/format.ts';
/**
 * Mobile implementation of the synchronous local-runtime ports used by `vfs`, `vfs-repos`, `notes`,
 * `qbank`, `anki`, `sync` and `chat`.
 *
 * Those ports mirror `node:fs` because the Rust side is synchronous (`std::fs`), while the mobile
 * Host has only the asynchronous `ctx.files` (OPFS). This module bridges the two with an in-memory
 * virtual tree:
 *
 * - the tree indexes disk-backed File snapshots in the background on plugin startup (`slots/`, `notes_assets/`,
 *   `chat_v2_temp/`, `chat_v2_artifacts/`, `textbooks/`, `attachments/`);
 * - every synchronous probe (`exists`, `isFile`, `isDir`, `fileLen`, `readFileSync`/`readBytes`,
 *   `readText`, `readDir`, `stat`, ...) is answered from that tree without touching the network;
 * - synchronous mutations are queued in order. Chat waits for the specific files it publishes
 *   before returning their locators. Unrelated background writes remain best-effort.
 *
 * Portability: this file must stay free of `node:*` imports — `scripts/portability/scan.mjs
 * --profile host/profiles/mobile.json` includes it through each plugin's `mobile.ts` entry.
 *
 * Operations that need Node-only capabilities (zstd, worker threads) keep throwing
 * `local filesystem unavailable: <op>`, exactly like the
 * previous default ports, so those commands keep their explicit degradation.
 */
import type { Context } from '@deepseek-ai/cordis';
import { FileError, type DirEntry, type FilesService, type FileStat, type FileKind, type LocalFileRef, type LocalFileSnapshot, type RenameOptions, type WalkEntry } from './api.ts';
import { isVirtualUri } from '../storage/file-names.ts';
import type { LocalRuntime as VfsLocalRuntime, LocalStats as VfsLocalStats, LocalBigStats as VfsLocalBigStats,
  LocalDirent as VfsLocalDirent, LocalAsyncHandle as VfsLocalAsyncHandle, LocalPath as VfsLocalPath } from '../../plugins/vfs/src/local-runtime.ts';
import type { NotesLocalRuntime, LocalStat as NotesLocalStat, LocalDirEntry as NotesLocalDirEntry,
  LocalPathClassification } from '../../plugins/notes/src/local-runtime.ts';
import type { QbankLocalRuntime, LocalReadHandle as QbankLocalReadHandle,
  LocalWriteHandle as QbankLocalWriteHandle } from '../../plugins/qbank/src/local-runtime.ts';
import type { AnkiLocalRuntime, LocalStat as AnkiLocalStat } from '../../plugins/anki/src/local-runtime.ts';
import type { LocalRuntime as SyncLocalRuntime, LocalStats as SyncLocalStats,
  LocalBigStats as SyncLocalBigStats, LocalAsyncHandle as SyncLocalAsyncHandle } from '../../plugins/sync/src/local-runtime.ts';
import type { VfsReposLocalRuntime, LocalStat as VfsReposLocalStat,
  LocalReadHandle as VfsReposLocalReadHandle, LocalWriteHandle as VfsReposLocalWriteHandle,
  LocalZipArchive, LocalWorkerHandle, LocalWorkerOptions } from '../../plugins/vfs-repos/src/local-runtime.ts';
import type { ChatLocalFs, LocalStat as ChatLocalStat,
  LocalReadHandle as ChatLocalReadHandle, LocalWriteHandle as ChatLocalWriteHandle } from '../../plugins/chat/src/local-fs.ts';
import { mobileNoteAssetDeletions } from '../storage-mobile/note-asset-deletions.ts';
import { mobileSyncFileTimes } from '../storage-mobile/sync-file-times.ts';
import type { SqlExecutor } from '../storage/api.ts';
import { decodeBase64Standard } from '../util/portable.ts';
import { createHasherSync } from '../crypto/sync.ts';
import { errnoCode } from '../paths/io-error.ts';
import pako from 'pako';
import { ZipArchiveReader } from '../../plugins/anki/src/apkg-zip.ts';

interface MobileStagedUpload {
  name: string;
  total: number;
  received: number;
  chunks: Uint8Array[];
}

const stagedUploads = new Map<string, MobileStagedUpload>();

export function beginMobileStagedUpload(name: string, totalSize: number): string {
  if (!Number.isSafeInteger(totalSize) || totalSize < 0) throw new Error('Invalid upload size');
  const uploadId = globalThis.crypto.randomUUID();
  stagedUploads.set(uploadId, { name, total: totalSize, received: 0, chunks: [] });
  return uploadId;
}

export function appendMobileStagedUpload(uploadId: string, offset: number, data: string | Uint8Array): number {
  const entry = stagedUploads.get(uploadId);
  if (!entry) throw new Error(`Unknown or expired upload: ${uploadId}`);
  if (offset !== entry.received) throw new Error(`Unexpected chunk offset ${offset} (expected ${entry.received})`);
  let bytes: Uint8Array;
  if (typeof data === 'string') {
    const decoded = decodeBase64Standard(data);
    if (decoded.error !== undefined) throw new Error(`Invalid chunk base64: ${decoded.error}`);
    bytes = new Uint8Array(decoded.bytes);
  } else bytes = data.slice();
  if (bytes.byteLength > 16 * 1024 * 1024) throw new Error('Chunk too large');
  if (entry.received + bytes.byteLength > entry.total) {
    abortMobileStagedUpload(uploadId);
    throw new Error('Chunk exceeds declared size');
  }
  entry.chunks.push(bytes);
  entry.received += bytes.byteLength;
  return entry.received;
}

export function abortMobileStagedUpload(uploadId: string): void {
  stagedUploads.delete(uploadId);
}

export function takeMobileStagedUpload(uploadId: string, tree: MobileLocalRuntime): ReturnType<VfsLocalRuntime['takeStagedUpload']> {
  const entry = stagedUploads.get(uploadId);
  if (!entry) throw new Error(`Unknown or expired upload: ${uploadId}`);
  stagedUploads.delete(uploadId);
  if (entry.received !== entry.total) throw new Error(`Upload incomplete: received ${entry.received} of ${entry.total} bytes`);
  const path = tree.resolvePath(`tmp/staged_uploads/${uploadId}.part`);
  let state: 'memory' | 'file' | 'disposed' = 'memory';
  return {
    path: () => {
      if (state === 'memory') {
        tree.writeBytes(path, concatenate(entry.chunks, entry.received));
        state = 'file';
        entry.chunks.length = 0;
      }
      return path;
    },
    name: () => entry.name,
    size: () => entry.received,
    readBounded: maxBytes => {
      if (entry.received > maxBytes) throw new Error(`File too large: ${entry.received} > ${maxBytes}`);
      if (state === 'disposed') throw ENOENT(path);
      return state === 'file' ? tree.readBytes(path) : concatenate(entry.chunks, entry.received);
    },
    dispose: () => {
      if (state === 'file') tree.removeForce(path);
      state = 'disposed';
      entry.chunks.length = 0;
    },
  };
}

/** The six plugin ports plus the chat port, all sharing one in-memory tree. */
export interface MobileLocalRuntimeBundle {
  readonly vfs: VfsLocalRuntime;
  readonly notes: NotesLocalRuntime;
  readonly qbank: QbankLocalRuntime;
  readonly anki: AnkiLocalRuntime;
  readonly sync: SyncLocalRuntime;
  readonly providerFiles: ProviderFiles;
  readyForSync(): Promise<void>;
  flushPending(): Promise<void>;
  loadPersistedFile(path: string): Promise<void>;
  readonly vfsRepos: VfsReposLocalRuntime;
  readonly chat: ChatLocalFs;
}

export interface MobileLocalRuntimeOptions {
  /** `readBundledText` for the anki port (builtin templates are a plugin data file, not OPFS). */
  readonly readBundledText?: (name: string) => string;
  readonly log?: { warn(message: string): void; debug?(message: string): void };
}

type Content = Uint8Array | LocalFileSnapshot;
const contentSize = (content: Content) => content instanceof Uint8Array ? content.byteLength : content.size;
const contentBytes = (content: Content) => content instanceof Uint8Array ? content : content.read();
const readContent = (content: Content, start?: number, end?: number) =>
  content instanceof Uint8Array ? content.slice(start, end) : content.read(start, end);

interface FileNode {
  readonly kind: 'file';
  revision: symbol;
  data: Content;
  readers: number;
  mtimeMs: number;
  /** OPFS has no utimes API. Retain the source timestamp on this version of the file. */
  remoteModifiedNs?: bigint;
  /** Atomic replacements can have the same byte length and physical millisecond. */
  sourceTimes?: Map<string, bigint>;
  untimedDownload?: string;
}

function matchesPersisted(stat: FileStat, node: FileNode): boolean {
  return stat.kind === 'file' && stat.size === contentSize(node.data) && stat.modifiedMs === node.mtimeMs;
}

function contentDigest(data: Content): string {
  const hash = createHasherSync('SHA-256'), size = contentSize(data);
  for (let offset = 0; offset < size; offset += 65536) {
    const end = Math.min(offset + 65536, size), chunk = readContent(data, offset, end);
    if (chunk.length !== end - offset) throw ESTALE();
    hash.update(chunk);
  }
  return hash.digestHex();
}

function downloadSnapshot(node: FileNode): LocalFileSnapshot {
  const { data, mtimeMs } = node;
  return data instanceof Uint8Array
    ? { size: data.length, modifiedMs: mtimeMs, read: (start, end) => data.subarray(start, end) }
    : data;
}

interface DirNode {
  readonly kind: 'directory';
  mtimeMs: number;
}

type Node = FileNode | DirNode;

interface OpenHandle {
  readonly path: string;
  readonly mode: 'read' | 'write' | 'append';
  position: number;
  node?: FileNode;
}

function unavailable(operation: string): never {
  throw new Error(`local filesystem unavailable: ${operation}`);
}

function ioError(code: string, message: string): Error {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

const ENOENT = (path: string) => ioError('ENOENT', `ENOENT: no such file or directory, open '${path}'`);
const EISDIR = (path: string) => ioError('EISDIR', `EISDIR: illegal operation on a directory, '${path}'`);
const ENOTDIR = (path: string) => ioError('ENOTDIR', `ENOTDIR: not a directory, '${path}'`);
const ENOTEMPTY = (path: string) => ioError('ENOTEMPTY', `ENOTEMPTY: directory not empty, '${path}'`);
const ESTALE = () => ioError('ESTALE', 'File changed after it was opened');
const EEXIST = (path: string) => ioError('EEXIST', `EEXIST: file already exists, '${path}'`);

function transientReadError(error: unknown): boolean {
  if (error instanceof FileError) return error.kind === 'Other';
  return ['EIO', 'EBUSY', 'EMFILE', 'ENFILE', 'EAGAIN'].includes(errnoCode(error) ?? '');
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concatenate(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}

/** Keep the bounded inflate contract used by APKG entry reads. */
function inflateRaw(bytes: Uint8Array, maxOutputLength?: number): Uint8Array {
  if (maxOutputLength === undefined) return pako.inflateRaw(bytes);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const inflater = new pako.Inflate({ raw: true });
  inflater.onData = (chunk: Uint8Array) => {
    total += chunk.length;
    if (total > maxOutputLength) {
      throw ioError('ERR_BUFFER_TOO_LARGE', `Inflated data exceeds ${maxOutputLength} bytes`);
    }
    chunks.push(chunk);
  };
  inflater.push(bytes, true);
  if (inflater.err) throw new Error(inflater.msg || 'Invalid raw deflate data');
  return concatenate(chunks, total);
}

/** Kids of a normalized absolute path, sorted by name (UTF-16 code units, like the desktop port). */
function basename(path: string): string {
  const index = path.lastIndexOf('/');
  return index < 0 ? path : path.slice(index + 1);
}

function dirname(path: string): string {
  const index = path.lastIndexOf('/');
  if (index <= 0) return '/';
  return path.slice(0, index);
}

/** Ports for the seven plugins, sharing one {@link MemoryTree}. */
export class MobileLocalRuntime {
  private readonly dataDir: string;
  private readonly files: () => FilesService | undefined;
  private readonly log?: MobileLocalRuntimeOptions['log'];
  private readonly readBundledText?: (name: string) => string;
  private readonly nodes = new Map<string, Node>();
  /** Indexed by node so a replacement at the same path cannot inherit an old write. */
  private readonly pendingWrites = new WeakMap<Node, Promise<void>>();
  /** Paths mutated while hydration was running: the OPFS scan must not overwrite them. */
  private readonly locallyWritten = new Set<string>();
  private readonly handles = new Map<number, OpenHandle>();
  private nextFd = 1;
  private flushChain: Promise<void> = Promise.resolve();
  private hydration: Promise<void> | null = null;
  private hydrated = false;
  private scanError: Error | undefined;
  private syncTimes?: ReturnType<typeof mobileSyncFileTimes>;
  private syncPreparation?: Promise<void>;
  private readonly pendingCopies = new Set<string>();

  constructor(dataDir: string, files: () => FilesService | undefined, options: MobileLocalRuntimeOptions = {}) {
    this.dataDir = dataDir.replace(/\/+$/, '') || '/';
    this.files = files;
    this.log = options.log;
    this.readBundledText = options.readBundledText;
    this.nodes.set(this.root, { kind: 'directory', mtimeMs: Date.now() });
  }

  /** OPFS side of the port; absent only before the files plugin has provided its service. */
  private get service(): FilesService | undefined {
    try { return this.files(); }
    catch { return undefined; }
  }

  private get root(): string { return '/'; }

  // ------------------------------------------------------------------ path algebra

  /** Lexical POSIX normalization; relative inputs resolve against the app data dir. */
  resolvePath(input: string | Uint8Array): string {
    let raw = typeof input === 'string' ? input : decodeUtf8(input);
    raw = raw.replaceAll('\\', '/');
    if (!raw.startsWith('/')) raw = `${this.dataDir}/${raw}`;
    const out: string[] = [];
    for (const part of raw.split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..') { out.pop(); continue; }
      out.push(part);
    }
    return `/${out.join('/')}`;
  }

  private ensureDirs(path: string): void {
    let current = '/';
    for (const part of path.split('/')) {
      if (part === '') continue;
      current = current === '/' ? `/${part}` : `${current}/${part}`;
      const existing = this.nodes.get(current);
      if (existing?.kind === 'file') throw ENOTDIR(current);
      if (!existing) this.nodes.set(current, { kind: 'directory', mtimeMs: Date.now() });
    }
  }

  // OPFS File snapshots become unreadable when their entry is replaced. Readers of the
  // same version share one node; detach its bytes only while that version is still in use.
  private preserveReaders(node: Node | undefined): void {
    if (node?.kind === 'file' && node.readers && !(node.data instanceof Uint8Array)) {
      node.data = readContent(node.data);
    }
  }

  private setFile(path: string, data: Content, localMutation = true): FileNode {
    this.ensureDirs(dirname(path));
    const existing = this.nodes.get(path);
    if (existing?.kind === 'directory') throw EISDIR(path);
    this.preserveReaders(existing);
    const mtimeMs = existing?.mtimeMs ?? Date.now();
    const node: FileNode = {
      kind: 'file', revision: Symbol(), readers: 0, data, mtimeMs: data instanceof Uint8Array ? mtimeMs : data.modifiedMs,
    };
    this.nodes.set(path, node);
    if (localMutation) this.markChanged(path);
    return node;
  }

  private async releasePersistedBytes(path: string, node: FileNode, ref?: LocalFileRef, written?: Uint8Array): Promise<void> {
    const files = this.service;
    if (this.nodes.get(path) !== node) return;
    let snapshot: LocalFileSnapshot | undefined;
    try {
      snapshot = ref ? await ref.openSnapshot() : await files?.openLocalSnapshot?.(path);
    } catch (error) {
      // Persistence already succeeded. Retain the in-memory bytes if the optional snapshot fails.
      this.log?.warn(`mobile local runtime could not open snapshot for ${path}: ${String(error)}`);
    }
    if (!snapshot || this.nodes.get(path) !== node) return;
    if (written) {
      // A fresh snapshot can already belong to a later writer. Keep the
      // worker revision only when it still describes exactly what we wrote.
      if (snapshot.size !== written.length || snapshot.modifiedMs !== node.mtimeMs) throw ESTALE();
      for (let start = 0; start < written.length; start += 65536) {
        const end = Math.min(start + 65536, written.length);
        const chunk = snapshot.read(start, end);
        if (chunk.length !== end - start || chunk.some((byte, i) => byte !== written[start + i])) throw ESTALE();
      }
    }
    node.data = snapshot;
    node.mtimeMs = snapshot.modifiedMs;
  }

  private node(path: string): Node {
    const input = this.resolvePath(path);
    const node = this.nodes.get(input);
    if (node === undefined) throw ENOENT(input);
    return node;
  }

  private fileNode(path: string): FileNode {
    const node = this.node(path);
    if (node.kind === 'directory') throw EISDIR(this.resolvePath(path));
    return node;
  }

  private dirNode(path: string): DirNode {
    const node = this.node(path);
    if (node.kind === 'file') throw ENOTDIR(this.resolvePath(path));
    return node;
  }

  private childNames(path: string): string[] {
    const prefix = path === '/' ? '/' : `${path}/`;
    const names: string[] = [];
    for (const key of this.nodes.keys()) {
      if (key === path || !key.startsWith(prefix)) continue;
      if (key.slice(prefix.length).includes('/')) continue;
      names.push(basename(key));
    }
    return names.sort();
  }

  /** Keep the queue usable after a failure, while exposing the original result to its owner. */
  private enqueue(operation: (files: FilesService) => Promise<void>): Promise<void> | undefined {
    const files = this.service;
    if (!files) return;
    const result = this.flushChain.then(() => operation(files));
    this.flushChain = result.catch((error: unknown) => {
      this.log?.warn(`mobile local runtime flush failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    return result;
  }

  // ------------------------------------------------------------------ background hydration

  /**
   * Starts (once) the OPFS scan that seeds the in-memory tree. If `ctx.files` is not published yet the
   * scan is retried by the next plugin that shares this instance, instead of latching an empty tree.
   */
  startHydration(): Promise<void> {
    if (this.hydration === null) {
      this.hydration = this.hydrate().then(() => {
        if (!this.hydrated) this.hydration = null;
      });
    }
    return this.hydration;
  }

  get isHydrated(): boolean { return this.hydrated; }

  private markChanged(path: string): void {
    if (!this.hydrated) this.locallyWritten.add(path);
  }

  private changedDuringHydration(path: string): boolean {
    for (let current = path; ; current = dirname(current)) {
      if (this.locallyWritten.has(current)) return true;
      if (current === '/') return false;
    }
  }

  private async hydrate(): Promise<void> {
    const files = this.service;
    if (files === undefined) return;
    this.scanError = undefined;
    // Only roots a synchronous port actually reads. `recovery/` and `tmp/` hold backup ZIPs and
    // picked archives; hydrating them would duplicate tens of megabytes into the Worker for nothing.
    const roots = [
      `${this.dataDir}/slots`,
      `${this.dataDir}/notes_assets`,
      `${this.dataDir}/chat_v2_temp`,
      `${this.dataDir}/chat_v2_artifacts`,
      `${this.dataDir}/textbooks`,
      `${this.dataDir}/attachments`,
      `${this.dataDir}/.skills`,
      `${this.dataDir}/plugins`,
      `${this.dataDir}/pdf_ocr_sessions`,
    ];
    for (const root of roots) {
      try {
        if (!(await files.exists(root))) continue;
        if (this.changedDuringHydration(this.resolvePath(root))) continue;
        this.ensureDirs(this.resolvePath(root));
        for await (const entry of walkEntries(files, root)) {
          const path = this.resolvePath(entry.path);
          if (this.changedDuringHydration(path)) continue;
          if (entry.kind === 'directory') {
            this.ensureDirs(path);
            continue;
          }
          if (entry.kind !== 'file') continue;
          try {
            const content = await (entry.openSnapshot?.() ?? files.openLocalSnapshot?.(entry.path) ?? files.readBytes(entry.path));
            const modifiedMs = content instanceof Uint8Array ? (await files.stat(entry.path)).modifiedMs : content.modifiedMs;
            if (!this.changedDuringHydration(path)) this.setFile(path, content, false).mtimeMs = modifiedMs;
          } catch (error) {
            const detail = `mobile local runtime could not hydrate ${entry.path}: ${error instanceof Error ? error.message : String(error)}`;
            this.scanError ??= new Error(detail);
            this.log?.warn(detail);
          }
        }
      } catch (error) {
        const detail = `mobile local runtime could not scan ${root}: ${error instanceof Error ? error.message : String(error)}`;
        this.scanError ??= new Error(detail);
        this.log?.warn(detail);
      }
    }
    if (this.scanError) return;
    this.hydrated = true;
    this.locallyWritten.clear();
  }

  // ------------------------------------------------------------------ synchronous file primitives

  exists(path: string | Uint8Array): boolean {
    return this.nodes.has(this.resolvePath(path));
  }

  isFile(path: string): boolean {
    return this.nodes.get(this.resolvePath(path))?.kind === 'file';
  }

  isDir(path: string): boolean {
    return this.nodes.get(this.resolvePath(path))?.kind === 'directory';
  }

  fileLen(path: string): number {
    const node = this.nodes.get(this.resolvePath(path));
    return node?.kind === 'file' ? contentSize(node.data) : 0;
  }

  readBytes(path: string): Uint8Array {
    return readContent(this.fileNode(path).data);
  }

  readText(path: string): string {
    return decodeUtf8(this.readBytes(path));
  }

  statPath(path: string | Uint8Array): Node & { size: number; mtimeMs: number } {
    const node = this.node(this.resolvePath(path));
    return Object.assign(node, { size: node.kind === 'file' ? contentSize(node.data) : 0 });
  }

  readDirNames(path: string): string[] {
    this.dirNode(path);
    return this.childNames(this.resolvePath(path));
  }

  readDirKind(path: string): Array<{ name: string; kind: FileKind }> {
    const dir = this.resolvePath(path);
    this.dirNode(dir);
    return this.childNames(dir).map(name => ({
      name,
      kind: this.nodes.get(`${dir === '/' ? '' : dir}/${name}`)!.kind,
    }));
  }

  mkdirp(path: string): void {
    const target = this.resolvePath(path);
    this.ensureDirs(target);
    const result = this.enqueue(files => files.mkdir(target, { recursive: true }));
    if (result) this.pendingWrites.set(this.dirNode(target), result);
  }

  writeBytes(path: string, bytes: Uint8Array, options?: { readonly exclusive?: boolean }): void {
    const target = this.resolvePath(path);
    if (options?.exclusive === true && this.nodes.has(target)) throw EEXIST(target);
    const data = bytes.slice();
    const node = this.setFile(target, data);
    if (options?.exclusive && this.service) return this.publishExclusive(target, node, data);
    const write = this.enqueue(async files => {
      await files.writeAtomic(target, data, { createParents: true });
      await this.releasePersistedBytes(target, node);
    });
    if (write) this.pendingWrites.set(node, write);
  }

  private writeDurableFile(path: string, source: Uint8Array | {
    node: FileNode; previous?: FileNode; committed(): void; failed(error: unknown): void;
  }, sha256?: string, exclusive = false): Promise<void> {
    const target = this.resolvePath(path);
    const opened = source instanceof Uint8Array ? undefined : source.node;
    const bytes = source instanceof Uint8Array ? source : contentBytes(source.node.data);
    const operation = this.flushChain.then(async () => {
      const service = this.service;
      if (!service) throw new Error('Mobile asset storage is unavailable');
      const existing = await service.exists(target) ? await service.stat(target) : null;
      if (exclusive && existing) throw EEXIST(target);
      if (existing && existing.kind !== 'file') throw EISDIR(target);
      let matches = false;
      if (sha256 && existing?.size === bytes.byteLength) {
        const hash = createHasherSync('SHA-256');
        const reader = (await service.openRead(target)).getReader();
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            hash.update(chunk.value);
          }
          matches = hash.digestHex() === sha256;
        } finally { reader.releaseLock(); }
      }
      const recover = async (error: unknown): Promise<never> => {
        if (!(source instanceof Uint8Array) && source.previous) {
          // Never replay a completed replacement against its old prefix.
          // Only a checked read of the exact bytes can advance the handle.
          try {
            const after = await service.stat(target);
            await this.assertPersistedFile(target, { ...source.node, mtimeMs: after.modifiedMs });
            if (this.nodes.get(target) !== source.node) throw ESTALE();
            source.node.mtimeMs = after.modifiedMs;
            source.committed();
          } catch { source.failed(error); }
        }
        throw error;
      };
      if (!matches) {
        // The old node is visible to synchronous open() until durable publication completes.
        const old = this.nodes.get(target);
        if (opened && old !== opened) throw ESTALE();
        if (!(source instanceof Uint8Array) && source.previous) {
          await this.assertPersistedFile(target, source.previous);
          if (this.nodes.get(target) !== opened) throw ESTALE();
        }
        if (old?.kind === 'file' && !(old.data instanceof Uint8Array)) old.data = readContent(old.data);
        let copyClosed = false;
        try {
          const previous = source instanceof Uint8Array ? undefined : source.previous;
          await service.writeAtomic(target, bytes, {
            createParents: true,
            webViewPrefix: previous && {
              target: downloadSnapshot(previous),
              closed: () => { copyClosed = true; },
              beforeCommit: () => { if (this.nodes.get(target) !== opened) throw ESTALE(); },
            },
          });
        } catch (error) {
          if (copyClosed) return recover(error);
          // Older WebViews can create a new file but cannot move a temporary file into
          // place. Never downgrade replacement, quota, permission or other I/O failures.
          if (existing || !(error instanceof FileError) || error.kind !== 'UnsupportedOnPlatform') throw error;
          if (opened && this.nodes.get(target) !== opened) throw ESTALE();
          await service.writeBytes(target, bytes, { createParents: true, exclusive: true });
        }
      }
      const persisted = await service.stat(target).catch(recover);
      if (persisted.kind !== 'file' || persisted.size !== bytes.byteLength) throw new Error(`Mobile asset was not completely persisted: ${target}`);
      // Flushing a handle persists its existing version, even for an empty reservation.
      const node = opened ?? this.setFile(target, bytes);
      node.mtimeMs = persisted.modifiedMs;
      if (source instanceof Uint8Array) await this.releasePersistedBytes(target, node);
      else {
        try { await this.releasePersistedBytes(target, node, undefined, bytes); }
        catch (error) { source.failed(error); throw error; }
        source.committed();
      }
    });
    // Other staged writes can proceed after a failed upload; the caller still sees the rejection.
    this.flushChain = operation.catch(() => undefined);
    return operation;
  }

  writeText(path: string, text: string): void {
    this.writeBytes(path, encodeUtf8(text));
  }

  appendBytes(path: string, bytes: Uint8Array): void {
    const target = this.resolvePath(path);
    const existing = this.nodes.get(target);
    const next = existing?.kind === 'file'
      ? concatenate([readContent(existing.data), bytes], contentSize(existing.data) + bytes.byteLength)
      : bytes.slice();
    const node = this.setFile(target, next);
    this.enqueue(async () => {
      if (existing?.kind === 'file') await this.service?.append(target, bytes, { createParents: true });
      else await this.service?.writeBytes(target, next, { createParents: true });
      await this.releasePersistedBytes(target, node);
    });
  }

  unlink(path: string): void {
    const target = this.resolvePath(path);
    const node = this.nodes.get(target);
    if (node === undefined) throw ENOENT(target);
    if (node.kind === 'directory') throw EISDIR(target);
    this.preserveReaders(this.nodes.get(target));
    this.nodes.delete(target);
    this.markChanged(target);
    this.enqueue(async () => { await this.service?.rm(target, { force: true }); });
  }

  rmdir(path: string): void {
    const target = this.resolvePath(path);
    this.dirNode(target);
    if (this.childNames(target).length > 0) throw ENOTEMPTY(target);
    this.preserveReaders(this.nodes.get(target));
    this.nodes.delete(target);
    this.markChanged(target);
    this.enqueue(async () => { await this.service?.rm(target, { recursive: false, force: true }); });
  }

  private directoryEntries(target: string): [string, Node][] {
    const prefix = target === '/' ? '/' : `${target}/`;
    return [...this.nodes].filter(([key]) => key === target || key.startsWith(prefix));
  }

  removeDirAll(path: string): void {
    const target = this.resolvePath(path);
    // The subtree may still be on disk only, or a snapshot read may already be in flight.
    this.markChanged(target);
    for (const [key, node] of this.directoryEntries(target)) {
      this.preserveReaders(node);
      this.nodes.delete(key);
    }
    this.enqueue(files => files.rm(target, { recursive: true, force: true }));
  }

  /** A failed hard delete must leave the session's existing files usable for a retry. */
  private removeDurablePath(path: string, options: { recursive?: boolean; force?: boolean } = {}, expected?: FileNode): Promise<void> {
    const target = this.resolvePath(path);
    this.markChanged(target);
    const result = this.enqueue(async files => {
      if (expected) {
        // Only repeat the read, never the removal. Keep the same node even
        // if another write was queued while the first read was pending.
        try { await this.assertPersistedFile(target, expected); }
        catch (error) {
          if (!transientReadError(error) || this.nodes.get(target) !== expected) throw error;
          await this.assertPersistedFile(target, expected);
        }
        if (this.nodes.get(target) !== expected) throw ESTALE();
      }
      const entries = this.directoryEntries(target);
      for (const [, node] of entries) this.preserveReaders(node);
      try { await files.rm(target, options); }
      catch (error) {
        // Let the caller recheck ownership before retrying a locked file.
        if (expected && error instanceof FileError && error.operation === 'rm' &&
            error.kind === 'Other' && error.osCode === 'NoModificationAllowedError') {
          throw Object.assign(ioError('EBUSY', error.message), { cause: error });
        }
        throw error;
      }
      for (const [key, node] of entries) {
        if (this.nodes.get(key) === node) this.nodes.delete(key);
      }
    });
    if (!result) throw new Error('Mobile storage is unavailable');
    return result;
  }

  removeForce(path: string): void {
    const target = this.resolvePath(path);
    this.preserveReaders(this.nodes.get(target));
    this.nodes.delete(target);
    this.markChanged(target);
    this.enqueue(async () => { await this.service?.rm(target, { force: true }); });
  }

  /** `rm` / `rmSync` semantics: directories need `recursive` or must be empty. */
  removePath(path: string, options: { readonly recursive?: boolean; readonly force?: boolean } = {}): void {
    const target = this.resolvePath(path);
    const node = this.nodes.get(target);
    if (node === undefined) {
      if (options.force === true) return;
      throw ENOENT(target);
    }
    if (node.kind === 'file') {
      this.preserveReaders(node);
      this.nodes.delete(target);
      this.markChanged(target);
      this.enqueue(async () => { await this.service?.rm(target, { force: true }); });
      return;
    }
    if (options.recursive === true) { this.removeDirAll(target); return; }
    if (this.childNames(target).length > 0) throw ENOTEMPTY(target);
    this.preserveReaders(this.nodes.get(target));
    this.nodes.delete(target);
    this.markChanged(target);
    this.enqueue(async () => {
      await this.service?.rm(target, { recursive: false, force: options.force === true });
    });
  }

  rename(from: string, to: string, verifySource = false): void {
    const source = this.resolvePath(from);
    const target = this.resolvePath(to);
    const node = this.nodes.get(source);
    if (node === undefined) throw ENOENT(source);
    this.ensureDirs(dirname(target));
    this.markChanged(source);
    this.markChanged(target);
    if (node.kind === 'directory') {
      const prefix = `${source}/`;
      const moves = [...this.nodes.entries()].filter(([key]) => key === source || key.startsWith(prefix));
      for (const [key] of moves) this.nodes.delete(key);
      for (const [key, value] of moves) {
        this.preserveReaders(this.nodes.get(target + key.slice(source.length)));
        this.nodes.set(`${target}${key.slice(source.length)}`, value);
        this.markChanged(`${target}${key.slice(source.length)}`);
      }
    } else {
      this.preserveReaders(this.nodes.get(target));
      this.nodes.delete(source);
      this.nodes.set(target, node);
    }
    // OPFS invalidates a File snapshot after its underlying entry moves.
    const moved = [...this.nodes.entries()].filter(([key, value]) =>
      (key === target || key.startsWith(target + '/')) && value.kind === 'file');
    for (const [, value] of moved) if (value.kind === 'file' && !(value.data instanceof Uint8Array)) {
      value.data = readContent(value.data);
    }
    // APKG export writes a temporary file and renames it synchronously. The shell
    // can open the target only after both operations have succeeded in OPFS.
    const sourceWrite = this.pendingWrites.get(node);
    const renamed = this.enqueue(async files => {
      await sourceWrite;
      if (verifySource && node.kind === 'file') {
        await this.assertPersistedFile(source, node);
        if (this.nodes.get(target) !== node || this.nodes.has(source)) throw ESTALE();
      }
      await this.movePersisted(files, source, target, node);
      for (const [key, value] of moved) if (value.kind === 'file') await this.releasePersistedBytes(key, value);
    });
    if (renamed) {
      for (const [, value] of moved) this.pendingWrites.set(value, renamed);
    }
  }

  private async movePersisted(
    files: FilesService, source: string, target: string, node: Node,
    download?: { previous?: FileNode; beforeCommit(): void; webViewGuard: NonNullable<RenameOptions['webViewGuard']> },
  ): Promise<void> {
    let webViewCopy;
    if (node.kind === 'file' && (download || (this.syncTimes && (node.sourceTimes || node.untimedDownload)))) {
      const physical = await files.stat(source);
      if (download) {
        // Reading the other file may have yielded to a change outside the Worker.
        if (!matchesPersisted(physical, node)) throw ESTALE();
        if (download.previous) {
          if (!matchesPersisted(await files.stat(target), download.previous)) throw ESTALE();
          this.preserveReaders(download.previous);
        } else if (await files.exists(target)) throw ESTALE();
        if (this.nodes.get(source) !== node || this.nodes.get(target) !== download.previous) throw ESTALE();
        download.beforeCommit();
      }
      if (node.sourceTimes && this.syncTimes) {
        for (const [digest, sourceNs] of node.sourceTimes) {
          // Older downloads may lack a plaintext checksum. Bind their copy
          // record to the same bytes the guarded writer will verify.
          const sha256 = download && !digest ? contentDigest(node.data) : digest;
          this.syncTimes.remember(target, physical.modifiedMs, physical.size, sha256, sourceNs);
          if (sha256) webViewCopy = this.syncTimes.webViewCopy(target, physical.modifiedMs, physical.size, sha256);
        }
      } else if (this.syncTimes && (download || node.untimedDownload)) {
        const sha256 = node.untimedDownload ?? contentDigest(node.data);
        webViewCopy = this.syncTimes.webViewCopy(target, physical.modifiedMs, physical.size, sha256, true);
      }
    }
    await files.rename(source, target, {
      overwrite: !download || !!download.previous, createParents: true, webViewCopy, webViewGuard: download?.webViewGuard,
    });
    if (node.kind === 'file') delete node.untimedDownload;
  }

  private async loadVersion(files: FilesService, path: string, previous: Node | undefined): Promise<void> {
    const snapshot = await files.openLocalSnapshot?.(path);
    const modified = snapshot?.modifiedMs ?? (await files.stat(path)).modifiedMs;
    const content = snapshot ?? await files.readBytes(path);
    if (this.nodes.get(path) !== previous) throw ESTALE();
    this.setFile(path, content).mtimeMs = modified;
  }

  // After a failed copy neither the old target nor the temporary source
  // necessarily describes the disk. Keep a verified source's revision so
  // its owner can still save a receipt or reclaim its decrypted output.
  private async reconcileCopy(files: FilesService, path: string, previous?: FileNode): Promise<void> {
    if (this.nodes.get(path) !== previous) return;
    if (previous) {
      try { await this.assertPersistedFile(path, previous); return; }
      catch {
        // Never refresh over an edit made while the disk check was pending.
        if (this.nodes.get(path) !== previous) return;
      }
    }
    try { await this.loadVersion(files, path, previous); }
    catch (error) {
      if (this.nodes.get(path) !== previous) return;
      this.nodes.delete(path);
      this.markChanged(path);
      if (error instanceof FileError && error.kind === 'NotFound') return;
      this.pendingCopies.add(path);
      throw error;
    }
  }

  // Keep both paths visible until the file service accepts the move. A failed
  // check must leave the original file and the resumable source in place.
  private async publishDownload(from: string, to: string, beforeCommit: () => void): Promise<void> {
    const source = this.resolvePath(from), target = this.resolvePath(to);
    const node = this.fileNode(source), previous = this.nodes.get(target);
    if (previous?.kind === 'directory') throw EISDIR(target);
    const sourceWrite = this.pendingWrites.get(node);
    const operation = this.enqueue(async files => {
      await sourceWrite;
      beforeCommit();
      this.preserveReaders(node);
      await this.assertPersistedFile(source, node);
      if (previous) await this.assertPersistedFile(target, previous);
      let copying = false;
      let copied: { modifiedMs: number; snapshot?: LocalFileSnapshot } | undefined;
      const checkNodes = () => {
        if (this.nodes.get(source) !== node || this.nodes.get(target) !== previous) throw ESTALE();
      };
      try {
        await this.movePersisted(files, source, target, node, {
          previous, beforeCommit,
          webViewGuard: {
            source: downloadSnapshot(node), target: previous && downloadSnapshot(previous),
            beforeCommit() {
              copying = true;
              checkNodes();
              beforeCommit();
            },
            committed(modifiedMs, snapshot) {
              checkNodes();
              copied = { modifiedMs, snapshot };
            },
          },
        });
      } catch (error) {
        if (copying) {
          // A readable target may be an empty reservation or an already
          // committed download. Neither is a new edit at the local write time.
          if (this.syncTimes) this.pendingCopies.add(target);
          await Promise.allSettled([
            this.reconcileCopy(files, source, node), this.reconcileCopy(files, target, previous),
          ]);
        }
        throw error;
      }
      if (copied) {
        node.mtimeMs = copied.modifiedMs;
        if (copied.snapshot) node.data = copied.snapshot;
      }
      if (this.nodes.get(source) === node) this.nodes.delete(source);
      if (this.nodes.get(target) === previous) this.nodes.set(target, node);
      this.markChanged(source);
      this.markChanged(target);
      if (!copied) await this.releasePersistedBytes(target, node);
    });
    if (!operation) throw new Error('Mobile storage is unavailable');
    await operation;
  }

  copyFile(from: string, to: string): void {
    const source = this.readBytes(from);
    const target = this.resolvePath(to);
    const node = this.setFile(target, source);
    this.enqueue(async () => {
      await this.service?.copyFile(this.resolvePath(from), target, { overwrite: true, createParents: true });
      await this.releasePersistedBytes(target, node);
    });
  }

  /** `mkdtemp`: caller passes the prefix; the random component is appended. */
  async makeTempDir(prefix: string): Promise<string> {
    const path = `${prefix}${Math.random().toString(36).slice(2, 10)}`;
    this.mkdirp(path);
    return this.resolvePath(path);
  }

  /** A terminated Worker cannot release its upload copies. This directory is
   * private to file uploads. Never reclaim older files in the shared tmp root,
   * a currently active directory, or a directory with unexpected contents. */
  private async clearInterruptedUploads(root: string): Promise<void> {
    const files = this.service;
    if (!files) throw new Error('Mobile storage is unavailable');
    if (!await files.exists(root)) return;
    for (const dir of await files.readDir(root)) {
      if (dir.kind !== 'directory' || this.nodes.has(dir.path)) continue;
      const name = /^ds-sync-up-[a-z0-9]{8}$/u.test(dir.name) ? 'source.tmp'
        : /^dsbk-up-[a-z0-9]{8}$/u.test(dir.name) ? 'payload.tmp' : null;
      if (!name) continue;
      const entries = await files.readDir(dir.path);
      // OPFS atomic writes use .<target>.<12 hexadecimal digits>.tmp.
      const safe = entries.every(entry => {
        const atomic = /^\.(source\.tmp|payload\.tmp)\.[0-9a-f]{12}\.tmp$/u.exec(entry.name);
        return entry.kind === 'file' && (atomic?.[1] ?? entry.name) === name;
      });
      if (!safe) continue;
      for (const entry of entries) await files.rm(entry.path, { force: true });
      await files.rm(dir.path, { force: true });
    }
  }

  private async restoreSyncTimes(times: ReturnType<typeof mobileSyncFileTimes>, target?: string): Promise<void> {
    const conflicts: string[] = [];
    await times.restore((path, physicalMs, size, sha256, sourceNs) => {
      const node = this.nodes.get(path);
      if (node?.kind !== 'file' || Math.trunc(node.mtimeMs) !== physicalMs || contentSize(node.data) !== size) return false;
      (node.sourceTimes ??= new Map()).set(sha256, sourceNs);
      // Asset scans supply the digest already calculated for the transfer.
      // Versions without a digest use physical metadata alone.
      if (!sha256) node.remoteModifiedNs = sourceNs;
      return true;
    }, async row => {
      const node = this.nodes.get(row.path);
      if (node?.kind !== 'file') return null;
      const size = contentSize(node.data), modified = Math.trunc(node.mtimeMs);
      if (row.size_bytes === size && contentDigest(node.data) === row.source_sha256) return modified;
      // createWritable leaves an existing file untouched until close(). A later
      // local edit must not be mistaken for a placeholder from an aborted copy.
      if (row.copy_origin !== 'new' || size !== 0 || row.size_bytes === 0) return null;
      if (row.placeholder_ms !== null && row.placeholder_ms !== modified) return null;
      // Re-read on the next attempt if saving or removing a locked file fails.
      // Guard the removal even when creating the conflict copy yielded to an edit.
      this.pendingCopies.add(row.path);
      if (row.placeholder_ms === null) {
        // An interrupted first read left no proof of ownership. Preserve the
        // file locally, but do not create a new backup on each locked retry.
        const files = this.service;
        if (!files) throw new Error('Mobile storage is unavailable');
        const lock = await files.openFile(row.path, { mode: 'readWrite' });
        try {
          if (lock.size !== 0 || this.nodes.get(row.path) !== node) throw ESTALE();
          const stamp = new Date().toISOString().replace(/[-:TZ.]/gu, '');
          const saved = row.path + '.conflict-' + globalThis.crypto.randomUUID() + '-' + stamp;
          await this.writeDurableFile(saved, this.readBytes(row.path), undefined, true);
          conflicts.push(saved);
        } finally { await lock.close(); }
      }
      await this.removeDurablePath(row.path, { force: true }, node);
      this.pendingCopies.delete(row.path);
      return null;
    }, target);
    if (conflicts.length) throw new Error('已保留中断下载期间无法确认的本机文件，请检查后重试同步：' + conflicts.join('、'));
  }

  private async prepareSyncState(syncState: (() => SqlExecutor) | undefined, uploadRoot: string): Promise<void> {
    // Successful access to sync_state requires the exclusive SQLite OPFS pool.
    // A second Worker in locked recovery mode must not touch the first one's files.
    const times = this.syncTimes ?? (syncState && mobileSyncFileTimes(syncState()));
    for (const path of this.pendingCopies) {
      const files = this.service, current = this.nodes.get(path);
      if (!files) throw new Error('Mobile storage is unavailable');
      if (current?.kind === 'directory') throw EISDIR(path);
      await this.reconcileCopy(files, path, current);
      if (this.syncTimes) await this.restoreSyncTimes(this.syncTimes, path);
      this.pendingCopies.delete(path);
    }
    if (!times || this.syncTimes) return;
    await this.restoreSyncTimes(times);
    await this.clearInterruptedUploads(uploadRoot);
    this.syncTimes = times;
  }

  // ------------------------------------------------------------------ fd-based reads / writes

  openFd(path: string, flags: string, mode?: { readonly exclusive?: boolean; readonly provider?: boolean }): number {
    const target = this.resolvePath(path);
    const exclusive = flags.includes('x') || mode?.exclusive === true;
    if (exclusive && this.nodes.has(target)) throw EEXIST(target);
    const append = flags.includes('a');
    if (flags.includes('w') || (mode?.provider && append && !this.nodes.has(target))) this.setFile(target, new Uint8Array(0));
    const node = this.nodes.get(target);
    if (node === undefined && !append) throw ENOENT(target);
    if (node?.kind === 'directory') throw EISDIR(target);
    const fd = this.nextFd++;
    const writing = flags.includes('w') || append || (mode?.provider && flags === 'r+');
    if (!writing && node) node.readers++;
    this.handles.set(fd, { node, path: target, mode: writing ? (append ? 'append' : 'write') : 'read', position: 0 });
    return fd;
  }

  readFd(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null): number {
    const handle = this.handles.get(fd);
    if (handle === undefined) throw ioError('EBADF', `EBADF: bad file descriptor, read`);
    const data = handle.node?.data ?? new Uint8Array(0);
    const start = position ?? handle.position;
    if (start >= contentSize(data)) return 0;
    const count = Math.min(length, contentSize(data) - start);
    buffer.set(data instanceof Uint8Array ? data.subarray(start, start + count) : data.read(start, start + count), offset);
    if (position === null) handle.position += count;
    return count;
  }

  writeFd(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null = null): number {
    const handle = this.handles.get(fd);
    if (handle === undefined) throw ioError('EBADF', `EBADF: bad file descriptor, write`);
    if (handle.mode === 'read') throw ioError('EBADF', 'EBADF: bad file descriptor, write');
    const chunk = buffer.slice(offset, offset + length);
    const handleData = handle.node ? contentBytes(handle.node.data) : new Uint8Array(0);
    const next = handle.mode === 'append'
      ? concatenate([handleData, chunk], handleData.byteLength + chunk.byteLength)
      : (() => {
        const start = position ?? handle.position;
        const required = start + chunk.byteLength;
        const out = new Uint8Array(Math.max(required, handleData.byteLength));
        out.set(handleData, 0);
        out.set(chunk, start);
        return out;
      })();
    if (handle.mode === 'write' && position === null) handle.position += chunk.byteLength;
    handle.node = this.setFile(handle.path, next);
    return length;
  }

  closeFd(fd: number): void {
    const handle = this.handles.get(fd);
    this.handles.delete(fd);
    if (!handle) return;
    if (handle.mode === 'read') {
      if (handle.node) handle.node.readers--;
      return;
    }
    const target = handle.path;
    const bytes = handle.node ? readContent(handle.node.data) : new Uint8Array(0);
    const node = this.fileNode(target);
    this.enqueue(async () => {
      await this.service?.writeBytes(target, bytes, { createParents: true });
      await this.releasePersistedBytes(target, node);
    });
  }

  // The worker revision cannot observe writes made directly through the file
  // service. Compare bounded reads even when size and modification time agree.
  private async assertPersistedFile(path: string, node: FileNode): Promise<void> {
    const files = this.service;
    if (!files) throw new Error('Mobile storage is unavailable');
    const before = await files.stat(path);
    const size = contentSize(node.data);
    if (!matchesPersisted(before, node)) throw ESTALE();
    if (!size) return;
    const reader = (await files.openRead(path, { end: size + 1 })).getReader();
    let offset = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const end = offset + chunk.value.length;
        const bytes = node.data instanceof Uint8Array ? node.data.subarray(offset, end) : node.data.read(offset, end);
        if (end > size || chunk.value.some((byte, index) => byte !== bytes[index])) throw ESTALE();
        offset = end;
      }
    } finally {
      try { if (offset !== size) await reader.cancel(); }
      finally { reader.releaseLock(); }
    }
    const after = await files.stat(path);
    if (offset !== size || after.kind !== 'file' || after.size !== size || after.modifiedMs !== before.modifiedMs) throw ESTALE();
  }

  private publishExclusive(target: string, node: FileNode, bytes: Uint8Array): void {
    const result = this.enqueue(async files => {
      try {
        if (this.nodes.get(target) !== node) return;
        const ref = await files.createLocalFileExclusive?.(target, bytes);
        if (!ref) await files.writeBytes(target, bytes, { createParents: true, exclusive: true });
        await this.releasePersistedBytes(target, node, ref);
      } catch (error) {
        if (this.nodes.get(target) === node) this.nodes.delete(target);
        throw error;
      } finally {
        this.pendingWrites.delete(node);
      }
    });
    if (!result) {
      if (this.nodes.get(target) === node) this.nodes.delete(target);
      throw new Error('Mobile storage is unavailable');
    }
    this.pendingWrites.set(node, result);
  }

  statFd(fd: number) {
    const handle = this.handles.get(fd);
    if (handle === undefined) throw ioError('EBADF', 'EBADF: bad file descriptor, fstat');
    return this.statShape(handle.path, undefined, handle.mode === 'read' ? handle.node : undefined);
  }

  async openAsync(path: string, flags: string): Promise<VfsLocalAsyncHandle> {
    const fd = this.openFd(path, flags);
    return {
      stat: async () => this.statFd(fd),
      read: async (buffer, offset = 0, length = buffer.byteLength, position = null) => ({
        bytesRead: this.readFd(fd, buffer, offset, length, position),
      }),
      close: async () => { this.closeFd(fd); },
    };
  }

  // ------------------------------------------------------------------ stat shapes

  statShape(path: string | Uint8Array, kindOverride?: FileKind, openedNode?: FileNode) {
    const target = this.resolvePath(path);
    const node = openedNode ?? this.nodes.get(target);
    const kind: FileKind = kindOverride ?? node?.kind ?? (() => { throw ENOENT(target); })();
    const size = node?.kind === 'file' ? contentSize(node.data) : 0;
    const mtimeMs = node?.kind === 'file' && node.remoteModifiedNs !== undefined
      ? Number(node.remoteModifiedNs / 1_000_000n) : node?.mtimeMs ?? 0;
    return {
      kind,
      size,
      mtimeMs,
      dev: 0,
      ino: 0,
      modifiedMs: mtimeMs,
      createdMs: null as number | null,
      unixMode: null as number | null,
      isFile: () => kind === 'file',
      isDirectory: () => kind === 'directory',
      isSymbolicLink: () => false,
    };
  }

  statBigShape(path: string | Uint8Array) {
    const shape = this.statShape(path);
    const node = this.node(this.resolvePath(path));
    return {
      ...shape,
      revision: node.kind === 'file' ? node.revision : undefined,
      size: BigInt(shape.size),
      mtimeNs: (node.kind === 'file' ? node.remoteModifiedNs : undefined) ?? BigInt(Math.trunc(shape.mtimeMs)) * 1_000_000n,
    };
  }

  // ------------------------------------------------------------------ plugin views

  /** Shared port object; `createMobileLocalRuntime` returns the per-plugin surface of this. */
  views(noteDeletionVfs?: () => SqlExecutor, syncState?: () => SqlExecutor): MobileLocalRuntimeBundle {
    const tree = this;
    const stat = (path: string | Uint8Array) => tree.statShape(path);
    const bigStat = (path: string | Uint8Array) => tree.statBigShape(path);
    const dirent = (path: string, name: string) => {
      const kind = tree.readDirKind(path).find(entry => entry.name === name)?.kind ?? 'other';
      return {
        name, kind,
        isFile: () => kind === 'file',
        isDirectory: () => kind === 'directory',
        isSymbolicLink: () => false,
      };
    };

    const vfs: VfsLocalRuntime = {
      existsSync: path => tree.exists(path),
      readFileSync: path => tree.readBytes(path),
      writeFileSync: (path, data) => tree.writeBytes(path, data),
      mkdirSync: (path) => { tree.mkdirp(path); return undefined; },
      rmSync: (path, options) => { tree.removePath(path, options); },
      renameSync: (from, to) => tree.rename(from, to),
      renameSyncWithRetry: (from, to) => tree.rename(from, to),
      statSync: path => stat(path) as unknown as VfsLocalStats,
      statBigSync: path => bigStat(path) as unknown as VfsLocalBigStats,
      lstatSync: path => stat(path) as unknown as VfsLocalStats,
      realpathSync: path => tree.resolvePath(path),
      readdirSync: path => tree.readDirNames(path),
      readdirDirentsSync: (path): VfsLocalDirent[] =>
        tree.readDirKind(path).map(entry => dirent(path, entry.name)),
      openSync: (path, flags) => tree.openFd(path, flags),
      readSync: (fd, buffer, offset, length, position) => tree.readFd(fd, buffer, offset, length, position),
      writeSync: (fd, buffer, offset, length) => tree.writeFd(fd, buffer, offset, length),
      closeSync: fd => tree.closeFd(fd),
      fstatSync: fd => tree.statFd(fd) as unknown as VfsLocalStats,
      copyFileSync: (from, to) => tree.copyFile(from, to),
      tmpDir: () => `${tree.dataDir}/tmp`,
      homeDir: () => tree.dataDir,
      mkdtemp: prefix => tree.makeTempDir(prefix),
      statBig: async path => bigStat(path) as unknown as VfsLocalBigStats,
      open: (path, flags) => tree.openAsync(path, flags),
      writeFile: (path, data) => tree.writeDurableFile(path, data),
      readFileBounded: async (path, maxBytes) => readContent(tree.fileNode(path).data, 0, maxBytes + 1),
      rm: async (path, options) => { tree.removePath(path, options); },
      deviceIdEnv: () => null,
      takeStagedUpload: uploadId => takeMobileStagedUpload(uploadId, tree),
    };

    const waitForWrite = async (path: string): Promise<void> => {
      const target = tree.resolvePath(path);
      const node = tree.node(target);
      if (!tree.service) throw new Error('Mobile storage is unavailable');
      await tree.pendingWrites.get(node);
      if (tree.nodes.get(target) !== node) throw ENOENT(target);
    };

    const loadPersistedFile = async (path: string): Promise<void> => {
      const service = tree.service;
      if (!service) throw new Error('Mobile storage is unavailable');
      const target = tree.resolvePath(path);
      const previous = tree.nodes.get(target);
      const load = () => tree.loadVersion(service, target, previous);
      try { await load(); }
      catch (error) {
        // The atomic writer may already have replaced its reservation. Make
        // the result available for verified cleanup, but keep the read error.
        if (previous?.kind === 'file' && !contentSize(previous.data) &&
            tree.nodes.get(target) === previous && transientReadError(error)) await load();
        throw error;
      }
    };

    // A failed OPFS rename must reject the sync command and leave the old target readable.
    const renameDurableFile = async (from: string, to: string, verifySource = false) => {
      const source = tree.resolvePath(from), target = tree.resolvePath(to);
      const node = tree.node(source), previous = tree.nodes.get(target);
      const originalWrite = tree.pendingWrites.get(node);
      try {
        tree.rename(source, target, verifySource);
        await waitForWrite(target);
      } catch (error) {
        if (tree.nodes.get(target) === node) {
          if (previous) tree.nodes.set(target, previous);
          else tree.nodes.delete(target);
          if (!tree.nodes.has(source)) tree.nodes.set(source, node);
          if (originalWrite) tree.pendingWrites.set(node, originalWrite);
          else tree.pendingWrites.delete(node);
        }
        throw error;
      }
    };

    // The picker writes directly to OPFS on the UI thread, after the worker's
    // startup scan. Open just this selection, not every archive in tmp/.
    const preparePickedFile = async (path: string): Promise<void> => {
      const target = tree.resolvePath(path);
      if (!target.startsWith(tree.resolvePath('tmp/dialog-picks') + '/') || tree.exists(target)) return;
      if (await tree.service?.exists(target)) await loadPersistedFile(target);
    };

    const notes: NotesLocalRuntime = {
      preparePickedFile,
      exists: path => tree.exists(path),
      stat: path => stat(path) as NotesLocalStat,
      lstat: path => stat(path) as NotesLocalStat,
      realpath: path => tree.resolvePath(path),
      realpathNative: path => tree.resolvePath(path),
      readDirNames: path => tree.readDirNames(path),
      readDir: (path): NotesLocalDirEntry[] => tree.readDirKind(path),
      readBytes: path => tree.readBytes(path),
      writeBytes: (path, bytes, options) => tree.writeBytes(path, bytes, options),
      async prepareArchive(path) {
        // exports/ can contain very large archives. Never scan it or hydrate the rest on boot.
        const target = tree.resolvePath(path.trim());
        if (!target.startsWith(tree.resolvePath('exports') + '/') || tree.exists(target)) return;
        if (await tree.service?.exists(target)) await loadPersistedFile(target);
      },
      writeDurableFile: (path, bytes) => tree.writeDurableFile(path, bytes),
      ensureAssetPersisted: waitForWrite,
      mkdirp: path => tree.mkdirp(path),
      rmdir: path => tree.rmdir(path),
      unlink: path => tree.unlink(path),
      classifyPath: rawPath => classifyPath(rawPath),
      assetLocalPathFromKey: key => assetLocalPathFromKey(key),
      ...mobileNoteAssetDeletions({
        vfs: () => noteDeletionVfs?.() ?? unavailable('note deletion journal'),
        read: path => tree.exists(path) ? tree.readBytes(path) : undefined,
        enqueue(path, apply) {
          if (!tree.service) throw new Error('Mobile storage is unavailable');
          const target = tree.resolvePath(path);
          tree.preserveReaders(tree.nodes.get(target));
          tree.markChanged(target);
          tree.nodes.delete(target);
          return tree.enqueue(async files => {
            let deleted = false;
            try { deleted = await apply(files); }
            finally {
              if (!deleted && !tree.nodes.has(target) && await files.exists(target)) {
                const bytes = await (files.openLocalSnapshot?.(target) ?? files.readBytes(target));
                if (!tree.nodes.has(target)) tree.setFile(target, bytes);
              }
            }
          })!;
        },
      }),
      createWorkerPool: () => null,
      copyFileVerified: async (source, target) => {
        if (isVirtualUri(source)) unavailable(`copy ${source}`);
        await tree.writeDurableFile(target, tree.readBytes(source));
      },
      takeStagedUpload: uploadId => takeMobileStagedUpload(uploadId, tree),
    };

    const qbank: QbankLocalRuntime = {
      preparePickedFile,
      exists: path => tree.exists(path),
      stat: path => stat(path) as NotesLocalStat,
      removeFile: path => tree.unlink(path),
      writeFile: (path, bytes) => tree.writeBytes(path, bytes),
      mkdirp: path => tree.mkdirp(path),
      readFile: path => tree.readBytes(path),
      openRead: (path): QbankLocalReadHandle => {
        const fd = tree.openFd(path, 'r');
        return {
          size: () => tree.statFd(fd).size,
          read: buffer => tree.readFd(fd, buffer, 0, buffer.byteLength, null),
          close: () => tree.closeFd(fd),
        };
      },
      openWrite: (path): QbankLocalWriteHandle => {
        const fd = tree.openFd(path, 'w');
        return {
          write: bytes => { tree.writeFd(fd, bytes, 0, bytes.byteLength); },
          close: () => tree.closeFd(fd),
        };
      },
      deflateRaw: bytes => pako.deflateRaw(bytes),
      mkdirpAsync: async path => { tree.mkdirp(path); },
      writeFileAsync: (path, bytes) => tree.writeDurableFile(path, bytes),
      renameAsync: async (from, to) => { tree.rename(from, to); },
      copyFileVerified: async (source, target) => {
        if (isVirtualUri(source)) unavailable(`copy ${source}`);
        tree.copyFile(source, target);
      },
    };

    const anki: AnkiLocalRuntime = {
      readyForMedia: () => tree.startHydration(),
      exists: path => tree.exists(path),
      stat: path => stat(path) as AnkiLocalStat,
      lstat: path => stat(path) as AnkiLocalStat,
      realpath: path => tree.resolvePath(path),
      readBytes: path => tree.readBytes(path),
      writeBytes: (path, bytes, options) => tree.writeBytes(path, bytes, options),
      writeText: (path, text) => tree.writeText(path, text),
      mkdirp: path => tree.mkdirp(path),
      rename: (from, to) => tree.rename(from, to),
      remove(path) {
        const target = tree.resolvePath(path);
        const node = tree.nodes.get(target);
        // 排他创建失败时节点已撤销，磁盘上的同名文件不归本次导入所有。
        if (node?.kind !== 'file') return;
        const pending = tree.pendingWrites.get(node);
        if (!pending) tree.removeForce(target);
        else void pending.then(() => {
          if (tree.nodes.get(target) === node) tree.removeForce(target);
        }, () => {});
      },
      removeDir: path => tree.removeDirAll(path),
      readBundledText: name => {
        if (tree.readBundledText !== undefined) return tree.readBundledText(name);
        return unavailable(`read bundled ${name}`);
      },
      writeFile: (path, text) => tree.writeDurableFile(path, encodeUtf8(text)),
      async persistFile(path) {
        const node = tree.fileNode(path);
        const pending = tree.pendingWrites.get(node);
        if (pending) return pending;
        if (!(node.data instanceof Uint8Array)) return;
        const bytes = tree.readBytes(path);
        await tree.writeDurableFile(path, bytes, createHasherSync('SHA-256').update(bytes).digestHex());
      },
      mkdirpAsync: async path => { tree.mkdirp(path); },
      removeAsync: async path => { tree.removeForce(path); },
      copyFileVerified: async (source, target) => {
        if (isVirtualUri(source)) unavailable(`copy ${source}`);
        tree.copyFile(source, target);
      },
      deflateRaw: bytes => pako.deflateRaw(bytes),
      inflateRaw,
      zstdDecompress: () => unavailable('zstd'),
      probeTcp: async () => ({ message: 'local Anki desktop is unavailable on this platform' }),
    };

    const verifiedFile = (path: string, expected: symbol) => {
      const node = tree.fileNode(path);
      if (node.revision !== expected) throw ESTALE();
      return node;
    };
    const openExclusiveOutput = async (path: string): Promise<SyncLocalAsyncHandle> => {
      const handle = await providerFiles.open(path, 'wx');
      const target = tree.resolvePath(path);
      const reserved = tree.fileNode(target);
      const empty = bigStat(target);
      return {
        close: () => handle.close(),
        async transformFrom(source, transform, written) {
          const hash = createHasherSync('SHA-256');
          const report = async () => {
            if (tree.nodes.get(target) !== reserved) throw ESTALE();
            // The caller compares the loaded version with the bytes accepted
            // by the writer before authorizing publication or cleanup.
            try { await bundle.loadPersistedFile(target); }
            catch (error) {
              // A transient read may have installed a verified retry. A
              // displaced reservation must never report its replacement.
              const current = tree.nodes.get(target);
              if (transientReadError(error) && current?.kind === 'file' && current !== reserved) {
                written(hash.digestHex(), bigStat(target));
              }
              throw error;
            }
            written(hash.digestHex(), bigStat(target));
          };
          let committed = false;
          try {
            await tree.flushChain;
            const files = tree.service;
            if (!files) throw new Error('Mobile storage is unavailable');
            const input = await files.openRead(source);
            const output = await files.openWrite(target, {
              mode: 'atomic',
              onWebViewCopyClosed: () => { committed = true; },
            }).catch(async error => {
              await input.cancel(error).catch(() => undefined);
              throw error;
            });
            const writer = output.getWriter();
            try {
              await transform(input, new WritableStream<Uint8Array>({
                write(bytes) { hash.update(bytes); return writer.write(bytes); },
                async close() {
                  try {
                    await tree.assertPersistedFile(target, reserved);
                    if (tree.nodes.get(target) !== reserved) throw ESTALE();
                  } catch (error) {
                    await writer.abort(error).catch(() => undefined);
                    throw error;
                  }
                  await writer.close();
                  committed = true;
                },
                abort: reason => writer.abort(reason),
              }));
            } finally { writer.releaseLock(); }
          } catch (error) {
            if (committed) await report().catch(() => undefined);
            else written(createHasherSync('SHA-256').digestHex(), empty);
            throw error;
          }
          await report();
        },
      };
    };
    const sync: SyncLocalRuntime = {
      existsSync: path => tree.exists(path),
      statSync: path => stat(path) as SyncLocalStats,
      statBigSync: (path, sha256) => {
        if (sha256 !== undefined) {
          if (tree.pendingCopies.has(tree.resolvePath(path))) throw ESTALE();
          const file = tree.fileNode(textPath(path));
          if (file.sourceTimes) {
            const source = file.sourceTimes.get(sha256) ?? file.sourceTimes.get('');
            if (source !== undefined) file.remoteModifiedNs = source;
            else delete file.remoteModifiedNs;
          }
        }
        return bigStat(path) as SyncLocalBigStats;
      },
      lstatSync: path => stat(path) as SyncLocalStats,
      readdirSync: path => tree.readDirNames(textPath(path)),
      readdirSyncRaw: path => tree.readDirNames(textPath(path)).map(name => encodeUtf8(name)),
      mkdirSync: (path) => { tree.mkdirp(path); return undefined; },
      rmSync: (path, options) => { tree.removePath(path, options); },
      copyFileSync: (from, to) => tree.copyFile(from, to),
      copyFileDurably: (from, to) => tree.writeDurableFile(to, tree.readBytes(from), undefined, true),
      readFileSync: path => tree.readBytes(path),
      openSync: (path, flags) => tree.openFd(path, flags),
      writeSync: (fd, buffer, offset, length) => tree.writeFd(fd, buffer, offset, length),
      closeSync: fd => tree.closeFd(fd),
      tmpDir: purpose => purpose === 'upload' ? `${tree.dataDir}/tmp/.sync-upload-staging` : `${tree.dataDir}/tmp`,
      mkdtemp: prefix => tree.makeTempDir(prefix),
      mkdir: async path => { tree.mkdirp(path); await waitForWrite(path); return undefined; },
      stat: async path => stat(path) as SyncLocalStats,
      statBig: async path => bigStat(path) as SyncLocalBigStats,
      async rename(from, to, expected) {
        if (expected) verifiedFile(from, expected);
        await renameDurableFile(from, to, !!expected);
      },
      async rm(path, options, expected) {
        await tree.removeDurablePath(path, options, expected && verifiedFile(path, expected));
      },
      setModifiedTime: async (path, epochNanos, sha256 = '') => {
        const file = tree.fileNode(path);
        file.remoteModifiedNs = epochNanos;
        file.sourceTimes = new Map([[sha256, epochNanos]]);
      },
      markUntimedDownload: (path, sha256) => { tree.fileNode(path).untimedDownload = sha256; },
      writeFile: (path, data) => tree.writeDurableFile(path, data),
      open: async (path, flags): Promise<SyncLocalAsyncHandle> => {
        if (flags === 'wx') return openExclusiveOutput(path);
        const fd = tree.openFd(path, flags);
        return { close: async () => { tree.closeFd(fd); } };
      },
    };

    const vfsRepos: VfsReposLocalRuntime = {
      readyForAttachments: () => tree.startHydration(),
      platform: 'linux',
      exists: path => tree.exists(path),
      stat: path => stat(path) as VfsReposLocalStat,
      lstat: path => stat(path) as VfsReposLocalStat,
      realpath: path => tree.resolvePath(path),
      readFile: path => tree.readBytes(path),
      writeDurableFile: (path, bytes, sha256) => tree.writeDurableFile(path, bytes, sha256),
      appendFile: (path, bytes) => tree.appendBytes(path, bytes),
      mkdirp: path => tree.mkdirp(path),
      rename: (from, to) => tree.rename(from, to),
      remove: path => tree.unlink(path),
      removeForce: path => tree.removeForce(path),
      removeDirForce: path => tree.removeDirAll(path),
      readdir: path => tree.readDirNames(path),
      openWrite: (path): VfsReposLocalWriteHandle => {
        const fd = tree.openFd(path, 'w');
        return {
          write: bytes => { tree.writeFd(fd, bytes, 0, bytes.byteLength); },
          close: () => tree.closeFd(fd),
        };
      },
      openRead: (path): VfsReposLocalReadHandle => {
        const fd = tree.openFd(path, 'r');
        return {
          size: () => tree.statFd(fd).size,
          read: buffer => tree.readFd(fd, buffer, 0, buffer.byteLength, null),
          close: () => tree.closeFd(fd),
        };
      },
      readZip: (bytes): LocalZipArchive => {
        const archive = ZipArchiveReader.open(bytes);
        return { entries: Array.from({ length: archive.length }, (_, index) => {
          const entry = archive.entry(index);
          return { name: entry.name, size: entry.declaredSize };
        }) };
      },
      sleepSync: () => undefined,
      spawnWorker: (_options: LocalWorkerOptions): LocalWorkerHandle => unavailable('worker'),
    };

    const chat: ChatLocalFs = {
      readyForAttachments: () => tree.startHydration(),
      waitForWrite,
      zip(bytes) {
        const archive = ZipArchiveReader.open(bytes);
        return {
          entryCount: archive.length,
          inspectByIndex(index) {
            const { entry } = archive.inspectEntry(index);
            if (entry.flags & 1) throw new Error('Password required to decrypt file');
            // Match resolvePath: OPFS treats both slash styles as path separators.
            const name = entry.name.replaceAll('\\', '/');
            return {
              name, size: entry.declaredSize, compressedSize: entry.compressedSize,
              isDirectory: name.endsWith('/'), enclosedName: enclosedZipPath(name, true),
              unixMode: zipUnixMode(entry.versionMadeBy, entry.externalAttributes),
            };
          },
          readByIndex(index, maxBytes) {
            const expected = archive.entry(index).declaredSize;
            const data = archive.readEntry(index, Math.min(expected, maxBytes), inflateRaw);
            if (data.length !== expected) throw new Error('ZIP entry size mismatch');
            return data;
          },
        };
      },
      platform: 'linux',
      homeDir: () => tree.dataDir,
      exists: path => tree.exists(path),
      stat: path => stat(path) as ChatLocalStat,
      statMtimeNs: path => {
        const node = tree.nodes.get(tree.resolvePath(path));
        return node === undefined ? null : BigInt(Math.trunc(node.mtimeMs)) * 1_000_000n;
      },
      lstat: path => stat(path) as ChatLocalStat,
      realpath: path => tree.resolvePath(path),
      readBytes: path => tree.readBytes(path),
      openRead: (path): ChatLocalReadHandle => {
        const fd = tree.openFd(path, 'r');
        return {
          size: () => tree.statFd(fd).size,
          read: buffer => tree.readFd(fd, buffer, 0, buffer.byteLength, null),
          close: () => tree.closeFd(fd),
        };
      },
      openExclusive: (path, expectedSize): ChatLocalWriteHandle => {
        // A staged disk file arrives in chunks. Its length has already been bounded and hashed.
        // Reserve once so every append does not copy the entire previous file.
        const target = tree.resolvePath(path);
        if (tree.exists(target)) throw EEXIST(target);
        const bytes = new Uint8Array(expectedSize);
        let written = 0;
        let closed = false;
        const node = tree.setFile(target, bytes.subarray(0, 0));
        return {
          write(chunk) {
            if (closed) throw ioError('EBADF', 'Cannot write to a closed attachment');
            if (written + chunk.length > bytes.length) throw new Error('Attachment source changed while it was being staged');
            bytes.set(chunk, written);
            written += chunk.length;
            node.data = bytes.subarray(0, written);
            node.revision = Symbol();
          },
          close() {
            if (closed) return;
            closed = true;
            if (tree.nodes.get(target) !== node) return;
            if (written !== expectedSize) {
              tree.nodes.delete(target);
              return;
            }
            tree.publishExclusive(target, node, bytes);
          },
        };
      },
      mkdirp: path => tree.mkdirp(path),
      mkdirExclusive: path => {
        const target = tree.resolvePath(path);
        if (tree.exists(target)) return false;
        if (!tree.service) throw new Error('Mobile storage is unavailable');
        tree.ensureDirs(target);
        const node = tree.dirNode(target);
        const result = tree.enqueue(async files => {
          try { await files.mkdir(target, { recursive: false }); }
          catch (error) {
            if (tree.nodes.get(target) === node) tree.nodes.delete(target);
            throw error;
          }
        });
        if (result) tree.pendingWrites.set(node, result);
        return true;
      },
      writeTextIgnoring: (path, text) => {
        try { tree.writeText(path, text); return true; }
        catch { return false; }
      },
      writeText: (path, text) => tree.writeDurableFile(path, encodeUtf8(text)),
      unlink: path => tree.unlink(path),
      removeForce(path) {
        const target = tree.resolvePath(path);
        const node = tree.nodes.get(target);
        if (!node) return;
        // A scan can reject the new file before its queued exclusive create has started.
        // Discard that reservation without touching an unindexed file on disk.
        if (node.kind === 'file' && tree.pendingWrites.has(node)) tree.nodes.delete(target);
        else tree.removeForce(target);
      },
      removeDirForce: path => tree.removeDurablePath(path, { recursive: true, force: true }),
    };

    const providerStat = (path: string, node = tree.node(path)) => node.kind === 'file'
      ? { ...tree.statShape(path, undefined, node), revision: node.revision,
        verifyPersisted: () => tree.assertPersistedFile(tree.resolvePath(path), node) }
      : stat(path);
    const providerFiles: ProviderFiles = {
      constants: { O_APPEND: 1024, O_CREAT: 64, O_WRONLY: 1 },
      tmpDir: sync.tmpDir,
      async mkdtemp(prefix) {
        const first = tree.resolvePath(prefix + Math.random().toString(36).slice(2, 10));
        let created: string | undefined;
        await tree.enqueue(async files => {
          await files.mkdir(dirname(first), { recursive: true });
          for (const path of [first, first + '-' + globalThis.crypto.randomUUID()]) {
            if (tree.nodes.has(path)) continue;
            try { await files.mkdir(path, { recursive: false }); }
            catch (error) {
              if (error instanceof FileError && error.kind === 'AlreadyExists') continue;
              throw error;
            }
            if (tree.nodes.has(path)) throw ESTALE();
            tree.ensureDirs(path);
            created = path;
            return;
          }
          throw EEXIST(first);
        });
        if (!created) throw new Error('Mobile storage is unavailable');
        return created;
      },
      async prepareDownloadPartial(path) {
        const target = tree.resolvePath(path);
        if (!tree.exists(target) && await tree.service?.exists(target)) await loadPersistedFile(target);
      },
      async mkdir(path) { tree.mkdirp(path); return undefined; },
      async stat(path) { return providerStat(path); },
      async lstat(path) { return providerStat(path); },
      async readFile(path) { return tree.readBytes(path); },
      writeFile: (path, bytes) => tree.writeDurableFile(path, bytes),
      async copyFile(from, to) { await tree.writeDurableFile(to, tree.readBytes(from)); },
      async link(from, to) {
        if (tree.exists(to)) throw EEXIST(to);
        const bytes = tree.readBytes(from);
        const files = tree.service;
        if (!files) throw new Error('Mobile storage is unavailable');
        await tree.flushChain;
        await files.writeBytes(to, bytes, { exclusive: true, createParents: true });
        const persisted = await files.stat(to);
        if (persisted.size !== bytes.length) throw new Error('Incomplete mobile file copy');
        const path = tree.resolvePath(to);
        const node = tree.setFile(path, bytes);
        node.mtimeMs = persisted.modifiedMs;
        await tree.releasePersistedBytes(path, node);
      },
      rename: (from, to, beforeCommit) => beforeCommit
        ? tree.publishDownload(from, to, beforeCommit)
        : renameDurableFile(from, to, true),
      unlink: path => tree.removeDurablePath(path, {}, tree.fileNode(path)),
      rm: (path, options) => {
        const node = tree.nodes.get(tree.resolvePath(path));
        return tree.removeDurablePath(path, options, node?.kind === 'file' ? node : undefined);
      },
      async rmdir(path) {
        const target = tree.resolvePath(path), node = tree.dirNode(target);
        const result = tree.enqueue(async files => {
          if ((await files.stat(target)).kind !== 'directory' || tree.nodes.get(target) !== node) throw ESTALE();
          if (tree.childNames(target).length) throw ENOTEMPTY(target);
          await files.rm(target, { recursive: false });
          if (tree.nodes.get(target) === node) tree.nodes.delete(target);
        });
        if (!result) throw new Error('Mobile storage is unavailable');
        await result;
      },
      async readdir(path) { return tree.readDirNames(path); },
      async *readChunks(path, chunkSize) {
        if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) throw new RangeError('Invalid chunk size');
        const fd = tree.openFd(path, 'r');
        try {
          const { size } = tree.statFd(fd);
          for (let offset = 0; offset < size; offset += chunkSize) {
            const chunk = new Uint8Array(Math.min(chunkSize, size - offset));
            tree.readFd(fd, chunk, 0, chunk.length, offset);
            yield chunk;
          }
        } finally { tree.closeFd(fd); }
      },
      async open(path, flags = 'r') {
        const mode = typeof flags === 'number' ? (flags & 1024 ? 'a' : flags & 1 ? 'w' : 'r') : flags;
        const exclusive = mode.includes('x');
        if (exclusive) {
          // Reserve on disk before returning a handle. A file may have been
          // created outside this worker since its initial directory scan.
          const target = tree.resolvePath(path);
          const files = tree.service;
          if (!files) throw new Error('Mobile storage is unavailable');
          if (tree.exists(target) || await files.exists(target)) throw EEXIST(target);
          tree.writeBytes(target, new Uint8Array(), { exclusive: true });
          const reserved = tree.fileNode(target);
          try { await waitForWrite(target); }
          catch (error) {
            if (error instanceof FileError && error.kind === 'AlreadyExists') throw EEXIST(target);
            throw error;
          }
          const physical = await files.stat(target).catch(error => {
            if (!transientReadError(error) || tree.nodes.get(target) !== reserved) throw error;
            return files.stat(target);
          });
          if (tree.nodes.get(target) !== reserved || physical.kind !== 'file' || physical.size !== 0) throw ESTALE();
          reserved.mtimeMs = physical.modifiedMs;
        }
        let dirty = !exclusive && (mode.includes('w') || (mode.includes('a') && !tree.exists(path)));
        const fd = tree.openFd(path, exclusive ? 'r+' : mode, { provider: true });
        // A failed final flush must not make uncommitted bytes visible to a
        // subsequent open, including a retry that could skip a complete file.
        let persisted = dirty ? undefined : tree.handles.get(fd)?.node;
        const openedNode = (writing = false) => {
          const handle = tree.handles.get(fd);
          if (!handle?.node || (writing && handle.mode === 'read')) throw ioError('EBADF', 'Bad file descriptor');
          if (writing && tree.nodes.get(handle.path) !== handle.node) throw ESTALE();
          return handle.node;
        };
        const write = (bytes: Uint8Array, offset = 0, length = bytes.length - offset, position: number | null = null) => {
          openedNode(true);
          const bytesWritten = tree.writeFd(fd, bytes, offset, length, position);
          dirty = true;
          return { bytesWritten };
        };
        let failedCopy: { error: unknown } | undefined;
        const sync = async () => {
          if (failedCopy) throw failedCopy.error;
          if (!dirty) return;
          const node = openedNode(true);
          const previous = exclusive || mode === 'r+' ? persisted : undefined;
          await tree.writeDurableFile(path, {
            node, previous,
            failed(error) { failedCopy = { error }; },
            committed() {
              persisted = node;
              if (tree.handles.get(fd)?.node === node) dirty = false;
            },
          });
        };
        return {
          async stat() { return providerStat(path, openedNode()); },
          async read(buffer, offset = 0, length = buffer.length - offset, position = null) {
            return { bytesRead: tree.readFd(fd, buffer, offset, length, position) };
          },
          async truncate(size) {
            const node = openedNode(true);
            if (!Number.isSafeInteger(size) || size < 0) throw new RangeError('Invalid file size');
            const bytes = new Uint8Array(size);
            if (size) bytes.set(readContent(node.data, 0, size));
            const handle = tree.handles.get(fd)!;
            handle.node = tree.setFile(handle.path, bytes);
            dirty = true;
          },
          async write(...args) { return write(...args); },
          async writeFile(bytes) { write(bytes); },
          sync,
          async close() {
            const handle = tree.handles.get(fd);
            if (!handle) return;
            const pending = sync();
            if (handle.mode === 'read') tree.closeFd(fd);
            else tree.handles.delete(fd);
            try { await pending; }
            catch (error) {
              if ((mode === 'r+' || mode.includes('x')) && tree.nodes.get(handle.path) === handle.node) {
                if (persisted && !failedCopy) tree.nodes.set(handle.path, persisted);
                else tree.nodes.delete(handle.path);
              }
              throw error;
            }
          },
        };
      },
      async createZipWriter(path) {
        const handle = await providerFiles.open(path, 'wx');
        const zip = new ZipWriter(handleZipSink(handle));
        return {
          async addFile(name, source) { await zip.addStream(name, providerFiles.readChunks(source, 256 * 1024)); },
          async finish() { try { return await zip.finish(); } finally { await handle.close(); } },
          async abort() { try { await handle.close(); } finally { await providerFiles.rm(path, { force: true }); } },
        };
      },
    };
    const bundle: MobileLocalRuntimeBundle = {
      vfs, notes, qbank, anki, sync, providerFiles, vfsRepos, chat,
      readyForSync: async () => {
        await tree.startHydration();
        await tree.flushChain;
        if (tree.scanError) throw tree.scanError;
        if (!tree.hydrated) throw new Error('Mobile storage is unavailable');
        if (tree.syncPreparation || tree.pendingCopies.size || (syncState && !tree.syncTimes)) {
          tree.syncPreparation ??= tree.prepareSyncState(syncState, sync.tmpDir('upload')).finally(() => {
            tree.syncPreparation = undefined;
          });
          await tree.syncPreparation;
        }
      },
      flushPending: () => tree.flushChain,
      loadPersistedFile,
    };
    return bundle;
  }

  // ------------------------------------------------------------------ helpers exposed for tests

  /** Snapshot of every file currently in the tree (tests / diagnostics). */
  snapshot(): Array<DirEntry> {
    return [...this.nodes.entries()].map(([path, node]): DirEntry => ({
      name: basename(path), path, kind: node.kind === 'file' ? 'file' : 'directory',
    })).sort((a, b) => a.path.localeCompare(b.path));
  }
}

function walkEntries(files: FilesService, root: string): AsyncIterable<WalkEntry & Partial<LocalFileRef>> {
  return files.walkLocal?.(root) ?? files.walk(root, { includeDirectories: true });
}

/** `unified_file_manager::classify_path` without the node-only canonicalisation. */
function classifyPath(rawPath: string): LocalPathClassification {
  const trimmed = rawPath.replace(/^\0+|\0+$/g, '').trim();
  if (trimmed === '') throw new Error('path must not be empty');
  if (isVirtualUri(trimmed)) return { kind: 'virtual', uri: trimmed };
  if (trimmed.includes('://')) return { kind: 'virtual', uri: trimmed };
  const local = trimmed.startsWith('file://') ? trimmed.slice('file://'.length) : trimmed;
  return { kind: 'local', path: local };
}

/** `file_deletion_queue.rs:145`: only the `active/` / `app_data/` namespaces map to local paths. */
function assetLocalPathFromKey(key: string): string {
  const local = key.startsWith('active/') ? key.slice('active/'.length)
    : key.startsWith('app_data/') ? key.slice('app_data/'.length)
      : null;
  if (local === null) throw new Error(`asset key is outside the local namespace: ${key}`);
  if (local.startsWith('/') || local.split('/').some(part => part === '..')) {
    throw new Error(`asset key is not a safe relative path: ${key}`);
  }
  return local;
}

function textPath(path: string | Uint8Array): string {
  return typeof path === 'string' ? path : decodeUtf8(path);
}

const runtimes = new Map<string, { bundle: MobileLocalRuntimeBundle; runtime: MobileLocalRuntime }>();

/**
 * Returns the shared mobile runtime for this app data dir, creating it on first use. Every plugin
 * entry calls this so `vfs`, `notes`, `qbank`, `anki`, `sync`, `vfs-repos` and `chat` see one tree.
 */
export function mobileLocalRuntime(ctx: Context, options: MobileLocalRuntimeOptions = {}): MobileLocalRuntimeBundle {
  const dataDir = ctx.app.dataDir;
  const log = options.log ?? ctx.logger('files.mobile');
  const cached = runtimes.get(dataDir);
  // Hydration is background work: plugin startup must not wait for a large OPFS scan.
  const hydrate = (runtime: MobileLocalRuntime): void => {
    void runtime.startHydration().catch((error: unknown) => {
      log.warn(`mobile local runtime hydration failed: ${
        error instanceof Error ? error.message : String(error)}`);
    });
  };
  if (cached !== undefined) {
    hydrate(cached.runtime);
    return cached.bundle;
  }
  const runtime = new MobileLocalRuntime(dataDir, () => {
    return ctx.reflect.get('files', false) as FilesService | undefined;
  }, { ...options, log });
  const bundle = runtime.views(() => ctx.storage.database('vfs'), () => ctx.storage.database('sync_state'));
  runtimes.set(dataDir, { bundle, runtime });
  hydrate(runtime);
  return bundle;
}

/** Test hook: drop the shared instances (no-op in production). */
export function resetMobileLocalRuntime(): void {
  runtimes.clear();
  stagedUploads.clear();
}

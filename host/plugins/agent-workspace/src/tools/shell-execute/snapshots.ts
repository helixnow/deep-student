/** Bounded filesystem snapshots and change summaries for shell execution. */
import * as fs from 'node:fs';
import path from 'node:path';
import { createHasherSync } from '../../../../../platform/crypto/sync.ts';
import { ItemRetainer } from '../../../../../platform/util/output-retention.ts';
import type { RuntimeRoot } from '../../../api.ts';
import type { JsonValue } from '../shared.ts';
import { canonicalPath, isWithin, sessionRoot, sha256Hex } from '../../runtime-paths.ts';
import { sessionRootDirectory } from '../../runtime-path-values.ts';
import type { ExternalFileSnapshot } from '../../workspace-change-set.ts';

const MAX_FILE_SNAPSHOT_ENTRIES = 1_000;
const MAX_FILE_CHANGE_ENTRIES = 200;
const MAX_REVERSIBLE_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const SNAPSHOT_IO_CONCURRENCY = 16;
const SNAPSHOT_SKIP_DIRECTORIES = new Set([
  '.git', 'node_modules', 'target', '.next', 'dist', 'build', '.turbo',
  '.venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.cache',
  'coverage', '.nuxt', '.svelte-kit', '.parcel-cache', '.gradle',
]);
export interface FileSnapshotEntry {
  bytes: number; modified_ms: number | null; sha256: string | null; content: Buffer | null;
}
export interface FileSnapshot { files: Map<string, FileSnapshotEntry>; skipped: number; truncated: boolean }
function sorted(keys: Iterable<string>): string[] {
  return [...keys].sort((left, right) => Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8')));
}
function normalizedRelativePath(target: string, base: string): string {
  const relative = isWithin(base, target) ? path.relative(base, target) : target;
  return relative.split(path.sep).join('/');
}
/** Rust runs this walk under spawn_blocking; async fs keeps the Host event loop serving other sessions meanwhile. */
export async function collectFileSnapshot(root: string, cwd: string, captureContent: boolean): Promise<FileSnapshot> {
  const files = new Map<string, FileSnapshotEntry>();
  let skipped = 0;
  let truncated = false;
  let capturedBytes = 0;
  const stack: string[] = [cwd];
  while (stack.length > 0 && !truncated) {
    if (files.size >= MAX_FILE_SNAPSHOT_ENTRIES) { truncated = true; break; }
    const dir = stack.pop();
    if (dir === undefined) break;
    if (SNAPSHOT_SKIP_DIRECTORIES.has(path.basename(dir))) { skipped += 1; continue; }
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
    catch { skipped += 1; continue; }
    for (let offset = 0; offset < entries.length && !truncated; offset += SNAPSHOT_IO_CONCURRENCY) {
      const slice = entries.slice(offset, offset + SNAPSHOT_IO_CONCURRENCY);
      const inspected = await Promise.all(slice.map(async entry => {
        if (entry.isSymbolicLink()) return { kind: 'skip' as const };
        if (entry.isDirectory() && SNAPSHOT_SKIP_DIRECTORIES.has(entry.name)) return { kind: 'skip' as const };
        const target = path.join(dir, entry.name);
        if (entry.isDirectory()) return { kind: 'dir' as const, target };
        let metadata: fs.Stats;
        try { metadata = await fs.promises.lstat(target); }
        catch { return { kind: 'skip' as const }; }
        if (metadata.isSymbolicLink()) return { kind: 'skip' as const };
        if (metadata.isDirectory()) return { kind: 'dir' as const, target };
        if (!metadata.isFile()) return { kind: 'skip' as const };
        return { kind: 'file' as const, target, metadata };
      }));

      const toRead: Array<{ target: string; metadata: fs.Stats }> = [];
      for (const item of inspected) {
        if (item.kind === 'skip') { skipped += 1; continue; }
        if (item.kind === 'dir') { stack.push(item.target); continue; }
        if (files.size + toRead.length >= MAX_FILE_SNAPSHOT_ENTRIES) { truncated = true; break; }
        if (captureContent) {
          if (capturedBytes + item.metadata.size > MAX_REVERSIBLE_SNAPSHOT_BYTES) { truncated = true; break; }
          capturedBytes += item.metadata.size;
        }
        toRead.push({ target: item.target, metadata: item.metadata });
      }

      if (toRead.length === 0) continue;
      if (!captureContent) {
        for (const item of toRead) {
          const modifiedMs = item.metadata.mtimeMs >= 0 ? Math.trunc(item.metadata.mtimeMs) : null;
          files.set(normalizedRelativePath(item.target, root), {
            bytes: item.metadata.size, modified_ms: modifiedMs, sha256: null, content: null,
          });
        }
        continue;
      }

      const readResults = await Promise.all(toRead.map(async item => {
        try {
          const bytes = await fs.promises.readFile(item.target);
          return { item, bytes };
        } catch {
          return { item, bytes: null };
        }
      }));
      for (const { item, bytes } of readResults) {
        if (bytes === null) {
          capturedBytes = Math.max(0, capturedBytes - item.metadata.size);
          skipped += 1;
          continue;
        }
        const modifiedMs = item.metadata.mtimeMs >= 0 ? Math.trunc(item.metadata.mtimeMs) : null;
        files.set(normalizedRelativePath(item.target, root), {
          bytes: item.metadata.size, modified_ms: modifiedMs, sha256: sha256Hex(bytes), content: bytes,
        });
      }
    }
  }
  return { files, skipped, truncated };
}
export function collectFileSnapshotBlocking(root: string, cwd: string, captureContent: boolean): Promise<FileSnapshot> {
  return collectFileSnapshot(root, cwd, captureContent);
}
export function externalSnapshot(snapshot: FileSnapshot): ExternalFileSnapshot {
  const result: ExternalFileSnapshot = new Map();
  for (const [file, entry] of snapshot.files) {
    if (entry.content === null || entry.sha256 === null) continue;
    result.set(file, { bytes: entry.content, sha256: entry.sha256 });
  }
  return result;
}
function snapshotEntriesEqual(left: FileSnapshotEntry, right: FileSnapshotEntry): boolean {
  if (left.bytes !== right.bytes || left.modified_ms !== right.modified_ms) return false;
  if (left.sha256 !== right.sha256) return false;
  if (left.content === null || right.content === null) return left.content === right.content;
  return left.content.equals(right.content);
}
export function fileChangeSummaryJson(root: RuntimeRoot, before: FileSnapshot | null,
  after: FileSnapshot | null, error: string | null): Record<string, JsonValue> {
  let created = 0;
  let modified = 0;
  let deleted = 0;
  const changes = new ItemRetainer<JsonValue>(MAX_FILE_CHANGE_ENTRIES, 'head');
  if (before !== null && after !== null) {
    for (const file of sorted(after.files.keys())) {
      const entry = after.files.get(file)!;
      const previous = before.files.get(file);
      if (previous === undefined) {
        created += 1;
        changes.append({ op: 'created', root_id: root.id, relative_path: file, bytes: entry.bytes });
      } else if (!snapshotEntriesEqual(previous, entry)) {
        modified += 1;
        changes.append({ op: 'modified', root_id: root.id, relative_path: file, bytes: entry.bytes });
      }
    }
    for (const file of sorted(before.files.keys())) {
      if (after.files.has(file)) continue;
      deleted += 1;
      changes.append({ op: 'deleted', root_id: root.id, relative_path: file, bytes: before.files.get(file)!.bytes });
    }
  }
  const { items, omitted } = changes.finish();
  return { created, modified, deleted, changes: items,
    changes_truncated: omitted > 0,
    tracked_files_before: before === null ? 0 : before.files.size,
    tracked_files_after: after === null ? 0 : after.files.size,
    snapshot_truncated: (before?.truncated ?? false) || (after?.truncated ?? false),
    snapshot_skipped: (before?.skipped ?? 0) + (after?.skipped ?? 0), error };
}

/** POSIX `SYMLOOP_MAX`; resolving more links than this fails with ELOOP, as the kernel would. */
export const PATH_HOLDERS_MAX_LINKS = 40;

/**
 * Returns the real directory holding every entry the kernel walks through to resolve `target`: each component of
 * `target` and, for every symbolic link or junction met on the way, each component of its target, followed hop by
 * hop. Whoever can write one of these directories can rename or replace the entry it holds and so redirect `target`.
 * Walking stops at the first missing entry; its holder is still included, since creating that entry redirects the
 * rest of the path too. Throws ELOOP after `maxLinks` links and rethrows any other filesystem error.
 */
export function pathHolders(target: string, maxLinks = PATH_HOLDERS_MAX_LINKS): string[] {
  const holders: string[] = [];
  let links = 0;
  const separators = path.sep === '\\' ? /[\\/]/ : /\//;
  const walk = (base: string, rest: string): void => {
    const root = path.isAbsolute(rest) ? path.parse(rest).root : '';
    let current = fs.realpathSync.native(root === '' ? base : root);
    for (const segment of rest.slice(root.length).split(separators)) {
      if (segment === '' || segment === '.') continue;
      if (segment === '..') { current = path.dirname(current); continue; }
      if (!holders.includes(current)) holders.push(current);
      const next = path.join(current, segment);
      const entry = fs.lstatSync(next, { throwIfNoEntry: false });
      if (entry === undefined) return;
      if (entry.isSymbolicLink()) {
        if (++links > maxLinks) {
          throw Object.assign(new Error(`Too many levels of symbolic links while resolving '${target}'`), { code: 'ELOOP' });
        }
        walk(current, fs.readlinkSync(next));
        try { current = fs.realpathSync.native(next); }
        catch (error) {
          if ((error as { code?: unknown }).code === 'ENOENT') return;
          throw error;
        }
      } else {
        current = fs.realpathSync.native(next);
      }
    }
  };
  const absolute = path.resolve(target);
  walk(path.parse(absolute).root, absolute);
  return holders;
}

const OUTPUT_DIRECTORY = 'tool-output';
export const OUTPUT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const OUTPUT_NAME = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}(?:\.[1-9][0-9]*\.txt|\.sha256)$/;

function privateOutputDirectory(directory: string): boolean {
  const stat = fs.lstatSync(directory);
  return stat.isDirectory() && canonicalPath(directory) === directory
    && (path.sep === '\\' || (stat.mode & 0o077) === 0);
}

function sameOutputFile(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.isFile() && a.nlink === 1n && a.dev === b.dev && a.ino === b.ino
    && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** Validate the session's own files just before publishing a locator. This does
 * not lock them against a subsequent edit by the workspace owner. */
export async function currentOutputSnapshot(dataDir: string, sessionId: string,
  stored: { path: string; bytes: number; parts: number }, signal?: AbortSignal, expected?: string): Promise<boolean> {
  const directory = path.join(sessionRoot(dataDir, sessionId, 'temp', false).path, OUTPUT_DIRECTORY);
  const first = stored.path.slice(OUTPUT_DIRECTORY.length + 1);
  if (!OUTPUT_NAME.test(first) || !first.endsWith('.1.txt') || !privateOutputDirectory(directory)) return false;
  const prefix = path.join(directory, first.slice(0, -'.1.txt'.length));
  const hash = createHasherSync('SHA-256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const seen = new Map<string, fs.BigIntStats>();
  let remaining = stored.bytes;
  // Copied receipts are checked against the authorized JSON. The original's
  // private checksum is neither copied nor looked up in the source session.
  for (let part = expected === undefined ? 0 : 1; part <= stored.parts; part++) {
    signal?.throwIfAborted();
    const target = part === 0 ? prefix + '.sha256' : prefix + '.' + part + '.txt';
    const before = fs.lstatSync(target, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || Number(before.mtimeMs) < Date.now() - OUTPUT_MAX_AGE_MS
      || (path.sep !== '\\' && (before.mode & 0o077n) !== 0n)) return false;
    const size = Number(before.size);
    if (part === 0 ? size !== 64 : size <= 0 || size > remaining) return false;
    const flags = fs.constants.O_RDONLY | (process.platform === 'win32' ? 0 : fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const file = await fs.promises.open(target, flags);
    try {
      if (!sameOutputFile(before, await file.stat({ bigint: true })) || !privateOutputDirectory(directory)) return false;
      for (let offset = 0; offset < size;) {
        signal?.throwIfAborted();
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (bytesRead === 0) return false;
        if (part === 0) expected = (expected ?? '') + buffer.toString('latin1', 0, bytesRead);
        else hash.update(buffer.subarray(0, bytesRead));
        offset += bytesRead;
      }
      if (part > 0) remaining -= size;
      seen.set(target, before);
    } finally { await file.close(); }
  }
  signal?.throwIfAborted();
  if (remaining !== 0 || expected !== hash.digestHex() || !privateOutputDirectory(directory)) return false;
  for (const [target, before] of seen) {
    if (!sameOutputFile(before, fs.lstatSync(target, { bigint: true }))) return false;
  }
  return true;
}

/** Session paths come from the same resolver as the workspace reader, never from the tool input. */
export async function openOutputSnapshot(dataDir: string, sessionId: string, id: string, part: number | 'sha256') {
  const name = id + (part === 'sha256' ? '.sha256' : '.' + part + '.txt');
  if (!sessionId.trim() || !dataDir || !OUTPUT_NAME.test(name)) throw new Error('Invalid output snapshot');
  const root = sessionRoot(dataDir, sessionId, 'temp', true).path;
  const directory = path.join(root, OUTPUT_DIRECTORY);
  try { fs.mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if ((error as { code?: string }).code !== 'EEXIST') throw error; }
  if (!privateOutputDirectory(directory)) throw new Error('Unsafe output directory');
  const target = path.join(directory, name);
  const handle = await fs.promises.open(target, 'wx', 0o600);
  try {
    const opened = await handle.stat({ bigint: true });
    const isCurrent = () => {
      const now = fs.lstatSync(target, { bigint: true });
      return now.isFile() && now.nlink === 1n && now.ino === opened.ino && now.dev === opened.dev
        && privateOutputDirectory(directory);
    };
    if (!isCurrent()) throw new Error('Output path changed');
    return {
      handle, path: `${OUTPUT_DIRECTORY}/${name}`, isCurrent,
      async readText() {
        if (!isCurrent()) throw new Error('Output snapshot changed');
        const reader = await fs.promises.open(target, 'r');
        try {
          const stat = await reader.stat({ bigint: true });
          if (stat.ino !== opened.ino || stat.dev !== opened.dev || !isCurrent()) throw new Error('Output snapshot changed');
          return await reader.readFile('utf8');
        } finally { await reader.close(); }
      },
      remove() {
        try { if (isCurrent()) fs.unlinkSync(target); } catch { return; /* Startup cleanup retries stale files. */ }
      },
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Remove only old, owned files. Never traverse links, recurse or clear the rest of a session. */
export async function collectExpiredOutputSnapshots(dataDir: string): Promise<void> {
  const cutoff = Date.now() - OUTPUT_MAX_AGE_MS;
  const container = path.join(canonicalPath(dataDir), sessionRootDirectory('', 'temp'));
  if (!fs.existsSync(container) || canonicalPath(container) !== container) return;
  for await (const session of await fs.promises.opendir(container)) {
    if (!session.isDirectory() || !/^v2-[a-z0-9_-]+-[a-f0-9]{32}$/.test(session.name)) continue;
    const directory = path.join(container, session.name, OUTPUT_DIRECTORY);
    try {
      if (!privateOutputDirectory(directory)) continue;
      for await (const entry of await fs.promises.opendir(directory)) {
        if (!entry.isFile() || !OUTPUT_NAME.test(entry.name)) continue;
        const target = path.join(directory, entry.name);
        const stat = fs.lstatSync(target, { throwIfNoEntry: false });
        if (stat?.isFile() && stat.mtimeMs < cutoff && privateOutputDirectory(directory)) fs.unlinkSync(target);
      }
    } catch { continue; /* Missing, inaccessible or concurrently removed session. */ }
  }
}

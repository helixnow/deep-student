import { errnoCode } from '../../../platform/paths/io-error.ts';
import { toBase64 } from '../../../platform/crypto/encoding.ts';
import { sha256Bytes, sha256Hasher, sha256Hex } from './hashing.ts';
import { basename, dirname, join } from '../../../platform/util/path.ts';
import type { CloudStorage, DownloadProgressCallback, VerifyDownloadReservation } from '../api.ts';
import { CloudStorageError, ioError } from './errors.ts';
import { openDownloadFile } from './fsutil.ts';
import { fs, type LocalFileStats } from './local-fs.ts';
import { captureTransfer, isTerminalTransferError, TransferRetriesExhausted } from './traits.ts';
import { defaultLogSink } from './logging.ts';

export const RESUMABLE_GET_ATTEMPTS = 3;

export async function destResumeLen(dest: string, remoteSize: number): Promise<number> {
  let metadata;
  try { metadata = await fs.lstat(dest); } catch { return 0; }
  if (!metadata.isSymbolicLink() && metadata.isFile() && metadata.size > 0 && metadata.size <= remoteSize) return metadata.size;
  await Promise.allSettled([fs.unlink(dest)]);
  return 0;
}

type Checkpoint = Pick<Awaited<ReturnType<typeof reserveDownloadPart>>, 'check' | 'verify' | 'confirm' | 'recheck'> & { assertActive(): void };

export async function getFileWithOptionalResume(
  storage: CloudStorage, key: string, dest: string, expectedChecksum?: string | null, progress?: DownloadProgressCallback | null,
  checkpoint?: Checkpoint,
): Promise<string> {
  const assertActive = captureTransfer(() => checkpoint?.assertActive());
  assertActive();
  if (!checkpoint || storage.supportsManagedDownload?.()) {
    return download(storage, key, dest, expectedChecksum, progress, checkpoint, assertActive);
  }

  // Older providers may truncate or rename over their destination. Give them
  // a fresh private directory, never an existing reservation or user path.
  const dir = await fs.mkdtemp(join(fs.tmpDir(), 'ds-sync-download-'));
  const scratch = join(dir, 'payload');
  let source: LocalFileStats | undefined;
  try {
    // Resumable legacy providers return an offset, not a digest. Defer
    // checksum rejection here so the generic verifier cannot unlink a swap.
    assertActive();
    const digest = storage.supportsResumableDownload()
      ? await download(storage, key, scratch, null, progress, undefined, assertActive)
      : await storage.getFile(key, scratch, expectedChecksum, progress);
    // A provider can yield to a final progress callback after closing the
    // file. Establish ownership before observing cancellation or copying.
    const candidate = await fs.lstat(scratch);
    if (!regularFile(candidate) || (expectedChecksum != null && digest !== expectedChecksum) ||
        await calculateFileHash(scratch, candidate.size) !== digest || !await unchanged(scratch, candidate)) {
      throw new CloudStorageError('Validation', '下载文件或校验和无效');
    }
    source = candidate;
    assertActive();
    const file = await openDownloadFile(dest, 0, checkpoint.verify);
    try {
      let copied = 0;
      for await (const chunk of fs.readChunks(scratch, 64 * 1024)) {
        copied += chunk.byteLength;
        if (copied > source.size) throw new CloudStorageError('Validation', '下载文件在复制时增长');
        assertActive();
        await file.write(chunk);
      }
    } finally { await file.close(); }
    return await verifyDownload(dest, digest, checkpoint, assertActive);
  } finally {
    // A failed provider may not have returned a digest. An exclusive
    // directory alone cannot prove who wrote its current contents.
    if (source) {
      try { if (await unchanged(scratch, source)) await fs.unlink(scratch); }
      catch (error) { reportCheckpointError(error); }
    }
    await fs.rmdir(dir).catch(reportCheckpointError);
  }
}

async function download(
  storage: CloudStorage, key: string, dest: string, expectedChecksum: string | null | undefined,
  progress: DownloadProgressCallback | null | undefined, checkpoint: Checkpoint | undefined, assertActive: () => void,
): Promise<string> {
  const verify: VerifyDownloadReservation | undefined = checkpoint && (async (opened, start) => {
    const writer = await checkpoint.verify(opened, start);
    assertActive();
    return writer;
  });
  if (verify && checkpoint) verify.beforeRetry = async () => {
    await checkpoint.recheck();
    assertActive();
  };
  assertActive();
  if (!storage.supportsResumableDownload()) {
    if (!checkpoint) {
      const result = await storage.getFile(key, dest, expectedChecksum, progress);
      assertActive();
      return result;
    }
    await checkpoint.check();
    assertActive();
    const result = await storage.getFile(key, dest, expectedChecksum, progress, verify);
    return verifyDownload(dest, expectedChecksum ?? result, checkpoint, assertActive);
  }
  const initial = await checkpoint?.check();
  assertActive();
  const info = await storage.stat(key);
  if (info === null) throw new CloudStorageError('NotFound', '云端文件不存在');
  for (let attempt = 1; ; attempt++) {
    assertActive();
    // A reserved empty file must keep its exclusive directory entry.
    const reserved = attempt === 1 ? initial : await checkpoint?.recheck();
    const size = reserved?.size ?? await destResumeLen(dest, info.size);
    const resumeFrom = size <= info.size ? size : 0;
    assertActive();
    try {
      if (verify) await storage.getFileResumable(key, dest, resumeFrom, progress, verify);
      else await storage.getFileResumable(key, dest, resumeFrom, progress);
    } catch (error) {
      assertActive();
      if (isTerminalTransferError(error)) throw error;
      if (attempt >= RESUMABLE_GET_ATTEMPTS) throw new TransferRetriesExhausted(error);
      defaultLogSink().warn(
        `续传下载失败，将按断点重试: attempt=${attempt} resume_from=${resumeFrom} key=${key}: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    return verifyDownload(dest, expectedChecksum, checkpoint, assertActive);
  }
}

async function verifyDownload(
  dest: string, expectedChecksum: string | null | undefined, checkpoint: Checkpoint | undefined, assertActive: () => void,
) {
  assertActive();
  const written = await checkpoint?.check();
  const actual = await calculateFileHash(dest, written?.size);
  assertActive();
  if (written) await checkpoint?.check(actual);
  assertActive();
  if (expectedChecksum != null && expectedChecksum !== actual) {
    await Promise.allSettled([fs.unlink(dest)]);
    throw new CloudStorageError('Validation', `校验和不匹配: 期望 ${expectedChecksum.slice(0, 8)}, 实际 ${actual.slice(0, 8)}`);
  }
  return actual;
}

export async function calculateFileHash(path: string, expectedSize?: number): Promise<string> {
  return hashFile(path, expectedSize);
}

async function hashFile(path: string, expectedSize?: number, prefix?: ReturnType<typeof sha256Hasher>): Promise<string> {
  const file = await fs.open(path, 'r').catch(error => { throw new CloudStorageError('FileSystem', `打开文件计算哈希失败 ${JSON.stringify(path)}: ${ioError(error)}`); });
  const hash = sha256Hasher();
  try {
    const buffer = new Uint8Array(expectedSize === undefined ? 8192 : 64 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await file.read(buffer).catch(error => { throw new CloudStorageError('FileSystem', `读取文件失败 ${JSON.stringify(path)}: ${ioError(error)}`); });
      if (bytesRead === 0) break;
      total += bytesRead;
      if (expectedSize !== undefined && total > expectedSize) throw new CloudStorageError('FileSystem', '计算哈希时文件增长');
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      prefix?.update(chunk);
    }
    if (expectedSize !== undefined && total !== expectedSize) throw new CloudStorageError('FileSystem', '计算哈希时文件缩短');
  } finally { await file.close(); }
  return hash.digestHex();
}

export function contentKeyedPartPath(dest: string, checksum: string): string {
  const name = basename(dest) || 'object';
  const tag = [...checksum].filter(ch => /^[a-fA-F0-9]$/.test(ch)).slice(0, 16).join('');
  return join(dirname(dest), `.${name}.${tag.length >= 8 ? tag : 'unknown'}.ds-dl.part`);
}

// A destination can contain dots, including another destination's entire name.
export function downloadPartOwner(entry: string): string | null {
  const name = /^\.(.+)\.(?:[a-f0-9]{8,16}|unknown)\.ds-dl\.part$/isu.exec(entry)?.[1];
  return !name || name === '.' || name === '..' ? null : name;
}

// Older clients already exclude these siblings from asset sync. Probe fixed
// slots per destination, even in directories with many attachments.
const slots = [0, 1, 2, 3];
function receiptPaths(dest: string): string[] {
  return slots.map(slot => join(dirname(dest), '.download-' + sha256Hex(JSON.stringify([dest, slot])).slice(0, 16)));
}

function regularFile(stat: LocalFileStats): boolean {
  return stat.isFile() && !stat.isSymbolicLink() && (stat.nlink === undefined || stat.nlink === 1);
}

function sameFile(stat: LocalFileStats, expected: LocalFileStats): boolean {
  return regularFile(stat) && stat.dev === expected.dev && stat.ino === expected.ino && stat.birthtimeMs === expected.birthtimeMs;
}

function missingOnly(error: unknown): null {
  if (errnoCode(error) === 'ENOENT') return null;
  throw error;
}

function sameVersion(stat: LocalFileStats, expected: LocalFileStats): boolean {
  return sameFile(stat, expected) && stat.size === expected.size
    && stat.ctimeMs === expected.ctimeMs && stat.revision === expected.revision
    // Persisting the same worker revision updates its physical modification time.
    && (expected.revision !== undefined || stat.mtimeMs === expected.mtimeMs);
}

async function readCheckpointState<T>(read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch (error) {
    if (!['EBUSY', 'EIO', 'EMFILE', 'ENFILE', 'EAGAIN'].includes(errnoCode(error) ?? '')) throw error;
    return read();
  }
}

async function unchanged(path: string, expected: LocalFileStats): Promise<boolean> {
  const stat = await fs.lstat(path).catch(missingOnly);
  return !!stat && sameVersion(stat, expected);
}

// OPFS has no stable inode. Bind the bytes as well as the destination,
// complete object identity and any physical file identity the port supplies.
function recordDigest(fields: unknown[]): string {
  return toBase64(sha256Bytes(JSON.stringify(fields)), { alphabet: 'url' });
}

function fingerprint(receipt: string, path: string, version: string, stat: LocalFileStats, hash: string): string {
  return recordDigest([receipt, path, version, stat.dev, stat.ino, stat.birthtimeMs, stat.size, hash]);
}

// A record can outlive its prefix if cleanup is interrupted. It carries
// three full digests, no filenames and no paths.
const receiptLimit = 160;
function receiptStamp(receipt: string, stat: LocalFileStats, body: string): string {
  return recordDigest([receipt, stat.dev, stat.ino, stat.birthtimeMs, body]);
}

async function receiptBytes(receipt: string, stat: LocalFileStats) {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > receiptLimit) return null;
  const file = await fs.open(receipt, 'r');
  const buffer = new Uint8Array(stat.size);
  try {
    let filled = 0;
    while (filled < stat.size) {
      const { bytesRead } = await file.read(buffer.subarray(filled));
      if (!bytesRead) throw new CloudStorageError('FileSystem', '下载断点记录读取不完整');
      filled += bytesRead;
    }
    return filled === stat.size ? buffer.subarray(0, filled) : null;
  } finally { await file.close(); }
}

async function readReceipt(dest: string, receipt: string) {
  const stat = await fs.lstat(receipt);
  const bytes = await receiptBytes(receipt, stat);
  if (!bytes) return null;
  const match = /^ds-dl-v2 ([a-fA-F0-9]{8,16}|unknown) ([A-Za-z0-9_-]{43}) ([A-Za-z0-9_-]{43}) ([A-Za-z0-9_-]{43})$/u.exec(new TextDecoder().decode(bytes));
  if (!match) return null;
  const [, tag, version, proof, stamp] = match;
  if (!tag || !version || !proof || stamp !== receiptStamp(receipt, stat, `${tag} ${version} ${proof}`)) return null;
  return { path: contentKeyedPartPath(dest, tag), version, proof, stat };
}

// A sync root has a single host. Serialize the last check and removal
// within it, so a concurrent cleaner cannot unlink a writer's new prefix.
const claiming = new Set<string>();

async function claimCheckpoints(dest: string, action: 'resume' | 'clean', accepts: (path: string, version: string) => boolean, scanned?: ReadonlySet<string>) {
  for (const receipt of receiptPaths(dest)) {
    if (scanned && !scanned.has(receipt)) continue;
    const record = await readReceipt(dest, receipt).catch(missingOnly);
    if (!record) continue;
    const { path, version, proof } = record;
    if (!accepts(path, version) && !scanned) continue;
    const stat = await fs.lstat(path).catch(missingOnly);
    if (!stat) {
      // No body means no authority to delete anything except this exact
      // receipt. A copied, replaced or incomplete record is left untouched.
      if (action === 'clean' && accepts(receipt, version) && !claiming.has(receipt)) {
        claiming.add(receipt);
        try {
          if (await unchanged(receipt, record.stat) && accepts(receipt, version)) await fs.rm(receipt);
        } finally { claiming.delete(receipt); }
      }
      continue;
    }
    if (!accepts(path, version) || !stat.isFile() || stat.isSymbolicLink()) continue;
    // Keep an unfinalized digest for later appends without reopening a
    // possibly unreadable path on cancellation.
    const prefix = action === 'resume' ? sha256Hasher() : undefined;
    const hash = await hashFile(path, stat.size, prefix);
    if (fingerprint(receipt, path, version, stat, hash) !== proof) continue;
    if (claiming.has(receipt)) throw new CloudStorageError('FileSystem', '下载断点正在使用，请重试');
    claiming.add(receipt);
    try {
      if (!await unchanged(receipt, record.stat) || !await unchanged(path, stat) || !accepts(path, version)) continue;
      if (action === 'resume') {
        await stat.verifyPersisted?.();
        await fs.rm(receipt);
        return { path, stat, prefix, hash };
      }
      // Leave the only ownership proof in place until removal succeeds,
      // including on a full disk where rewriting the receipt is impossible.
      await fs.rm(path);
      if (await unchanged(receipt, record.stat)) await fs.rm(receipt);
    } finally { claiming.delete(receipt); }
  }
}

// Cleanup must not mask the transfer or deletion error the caller can retry.
function reportCheckpointError(error: unknown): void {
  defaultLogSink().warn(`下载断点记录或清理失败: ${ioError(error)}`);
}

export async function cleanupStaleParts(
  dest: string, keep: string | null, allowed?: (path: string) => boolean, scanned?: ReadonlySet<string>,
): Promise<void> {
  await claimCheckpoints(dest, 'clean', path => path !== keep && (!allowed || allowed(path)), scanned);
}

async function createExclusive(path: string) {
  return fs.open(path, 'wx', 0o600).catch(error => {
    if (errnoCode(error) === 'EEXIST') return null;
    throw error;
  });
}

async function saveCheckpoint(dest: string, path: string, version: string, stat: LocalFileStats, hash: string): Promise<void> {
  const tag = basename(path).split('.').at(-3);
  for (const receipt of receiptPaths(dest)) {
    if (claiming.has(receipt)) continue;
    const file = await createExclusive(receipt);
    if (!file) continue;
    claiming.add(receipt);
    const proof = fingerprint(receipt, path, version, stat, hash);
    let bytes: Uint8Array = new Uint8Array();
    let empty: LocalFileStats | undefined;
    try {
      empty = await file.stat();
      const body = `${tag} ${version} ${proof}`;
      const stamp = receiptStamp(receipt, empty, body);
      bytes = new TextEncoder().encode(`ds-dl-v2 ${body} ${stamp}`);
      if (bytes.length > receiptLimit) throw new CloudStorageError('FileSystem', '下载断点记录过长');
      await file.writeFile(bytes);
      await file.sync();
    } catch (error) {
      const partial = await file.stat().catch(() => null);
      await file.close().catch(reportCheckpointError);
      // A failed mobile close restores the original empty reservation.
      if (empty?.revision && !empty.size && await unchanged(receipt, empty)) {
        await fs.rm(receipt).catch(reportCheckpointError);
      } else if (partial && partial.size <= bytes.length && await unchanged(receipt, partial)) {
        const content = await receiptBytes(receipt, partial).catch(() => null);
        if (content && content.every((byte, i) => byte === bytes[i])
          && await unchanged(receipt, partial)) await fs.rm(receipt).catch(reportCheckpointError);
      }
      throw error;
    } finally { claiming.delete(receipt); }
    // Once synced, a valid receipt owns the part even if closing reports an error.
    await file.close().catch(reportCheckpointError);
    return;
  }
  throw new CloudStorageError('FileSystem', '下载断点记录已被占用，已保留现有文件');
}

// An empty reservation has no receipt. After a busy removal, verify the
// original handle's version again before retrying the path once.
async function removeEmptyPart(path: string, empty: LocalFileStats): Promise<boolean> {
  if (!empty.ino && !empty.revision) return false;
  const matches = () => readCheckpointState(() => unchanged(path, empty));
  if (!await matches()) return false;
  try { await fs.rm(path); }
  catch (error) {
    if (errnoCode(error) !== 'EBUSY') throw error;
    if (!await matches()) return false;
    await fs.rm(path);
  }
  return true;
}

async function reservePart(dest: string, preferred: string, version: string, canResume: boolean) {
  if (canResume) {
    const record = await claimCheckpoints(dest, 'resume', (_, candidate) => candidate === version);
    if (record) return record;
  }
  await fs.mkdir(dirname(dest), { recursive: true });
  for (const slot of slots) {
    const path = slot === 0 ? preferred : contentKeyedPartPath(dest, sha256Hex(`${version}:${slot}`));
    const file = await createExclusive(path);
    if (!file) continue;
    let stat: LocalFileStats;
    try {
      // Retry only the read on the same exclusive handle, never the creation.
      stat = await readCheckpointState(() => file.stat());
      if (!regularFile(stat) || stat.size !== 0) throw new CloudStorageError('FileSystem', '下载预留文件已变化');
    } catch (error) {
      await file.close().catch(reportCheckpointError);
      throw error;
    }
    try { await file.close(); }
    catch (error) {
      await removeEmptyPart(path, stat).catch(reportCheckpointError);
      throw error;
    }
    return { path, stat, prefix: undefined, hash: undefined };
  }
  throw new CloudStorageError('FileSystem', '下载断点文件名被占用，已保留现有文件');
}

export async function reserveDownloadPart(dest: string, preferred: string, key: string, checksum: string | null) {
  // A short filename tag cannot distinguish two versions. Without a checksum
  // a later request cannot establish that the remote bytes are still the same.
  const version = recordDigest([key, checksum]);
  const { path, stat, prefix, hash: previous } = await reservePart(dest, preferred, version, checksum !== null);
  let current = stat;
  let stream = prefix;
  let digest = previous;
  let durable = true;
  let displaced = false;
  let pendingTimeChange = false;
  const replaced = () => {
    displaced = true;
    return new CloudStorageError('FileSystem', '下载断点已被替换，已停止写入');
  };
  const check = async (actual?: string) => {
    if (!durable) throw new CloudStorageError('FileSystem', '下载断点未持久化');
    if (displaced || !await unchanged(path, current)) throw replaced();
    if (actual !== undefined) {
      digest ??= stream?.digestHex();
      if (digest !== undefined && actual !== digest) throw replaced();
    }
    return current;
  };
  // A same-length edit can share the timestamp of the last physical write.
  // Rebuild the append state while checking the entire prefix on reopen.
  async function recheck() {
    const before = await check();
    if (!before.size || before.revision !== undefined) return before;
    const resumed = sha256Hasher();
    const actual = await hashFile(path, before.size, resumed);
    if (!stream && !digest) throw replaced();
    await check(actual);
    stream = resumed;
    return before;
  }
  async function timedVersion() {
    const after = await fs.lstat(path);
    // Darwin/BSD utimensat clamps st_birthtime down to a backdated mtime on the
    // same inode; accept a non-increasing birthtime only when dev/ino match,
    // then rely on full content hash verification in confirm()/pause().
    const birthtimeClamped = after.birthtimeMs !== undefined && current.birthtimeMs !== undefined
      && after.birthtimeMs <= current.birthtimeMs;
    const sameTimedFile = sameFile(after, current)
      || (regularFile(after) && after.dev === current.dev && after.ino === current.ino && birthtimeClamped);
    if (!sameTimedFile || after.revision !== current.revision || after.size !== current.size) throw replaced();
    return after;
  }
  const verify: VerifyDownloadReservation = async (opened, start) => {
    if (!sameVersion(opened, await recheck()) || (start && start !== current.size)) throw replaced();
    const next = start ? stream : sha256Hasher();
    if (!next) throw replaced();
    // An interrupted append may roll back to the previously committed prefix.
    // Do not use a digest that has consumed bytes from the failed write.
    let size = start;
    return {
      async beforeWrite(last, actual) {
        if (last.size !== size || !sameVersion(actual, last)) throw replaced();
        // A resumed writer can wait for the network after opening the file.
        if (start && size === start) await recheck();
      },
      write(bytes) {
        if (start) stream = undefined;
        next.update(bytes);
        size += bytes.byteLength;
      },
      finish(written, synced) {
        if (!sameFile(written, opened) || written.size !== size) throw replaced();
        current = written;
        durable = synced;
        stream = next;
        digest = undefined;
      },
    };
  };
  verify.beforeRetry = async () => { await recheck(); };
  return {
    path, check, recheck, verify, reportError: reportCheckpointError,
    async remove() {
      await check();
      await fs.rm(path);
    },
    // Keep the last verified identity and digest even when the very first
    // metadata read after setting the source time fails.
    async confirm(hash: string) {
      if (displaced || !durable || digest !== hash) throw replaced();
      pendingTimeChange = true;
      const after = await timedVersion();
      // A desktop timestamp update and an in-place edit can share a clock tick.
      if (after.revision === undefined || !sameVersion(after, current)) {
        if (await calculateFileHash(path, after.size) !== hash || !await unchanged(path, after)) throw replaced();
      }
      current = after;
      pendingTimeChange = false;
    },
    async pause(verifiedHash?: string) {
      if (displaced) throw replaced();
      if (pendingTimeChange && digest) {
        const after = await timedVersion();
        const actual = await calculateFileHash(path, after.size).catch(() => null);
        if ((actual !== null && actual !== digest) || !await unchanged(path, after)) throw replaced();
        // An unreadable file can retain its original proof for a later
        // checked claim, but cannot be removed on a failed receipt write.
        if (actual === null) return saveCheckpoint(dest, path, version, after, digest);
        current = after;
        pendingTimeChange = false;
      }
      if (!current.size) {
        if (!await removeEmptyPart(path, current)) throw replaced();
        return;
      }
      if (!await readCheckpointState(() => unchanged(path, current))) throw replaced();
      if (!durable && !current.verifyPersisted) { await fs.rm(path); return; }
      if (current.verifyPersisted) {
        // A mobile close may have persisted a failed sync. Recheck the exact
        // revision, retrying a failed read once, never a confirmed replacement.
        try { await current.verifyPersisted(); }
        catch (error) {
          if (errnoCode(error) === 'ESTALE') throw error;
          await current.verifyPersisted();
        }
        if (!await unchanged(path, current)) throw replaced();
      }
      try {
        digest ??= verifiedHash ?? stream?.digestHex();
        if (!digest) {
          digest = await calculateFileHash(path, current.size);
          await check();
        }
        await saveCheckpoint(dest, path, version, current, digest);
      } catch (error) {
        // Ports without an inode or a revision also need byte verification.
        const owned = !!current.ino || !!current.revision || (digest && await unchanged(path, current)
          && await calculateFileHash(path, current.size).catch(() => null) === digest);
        if (owned && await unchanged(path, current)) await fs.rm(path).catch(reportCheckpointError);
        throw error;
      }
    },
  };
}

export async function persistDownload(
  part: string, dest: string, check?: () => Promise<LocalFileStats>,
  active: () => void = captureTransfer(), beforeCommit = active,
): Promise<void> {
  if (part === dest) return;
  active();
  await fs.mkdir(dirname(dest), { recursive: true }).catch(error => { throw new CloudStorageError('FileSystem', `创建下载目录失败: ${ioError(error)}`); });
  // The part is a sibling. A failed rename must not turn into a non-atomic
  // overwrite of an existing note or database (e.g. a locked file on Windows).
  active();
  if (check) await check();
  active();
  try { await fs.rename(part, dest, beforeCommit); }
  catch (error) { throw new CloudStorageError('FileSystem', `保存下载文件失败: ${ioError(error)}`); }
}

import { createHasherSync } from '../../../../../platform/crypto/sync.ts';
import { sha256Hex } from '../../runtime-paths.ts';
import { currentOutputSnapshot, openOutputSnapshot, OUTPUT_MAX_AGE_MS } from './snapshots.ts';

/** The reader hashes the entire file on every page. Keep individual parts well below its 64 MiB limit. */
const PART_BYTES = 8 * 1024 * 1024;
const READ_HINT = 'Use builtin-workspace_file_read with root_id and path. For each file, continue from next_offset'
  + ' with the previous page’s sha256 as expected_hash until eof.';
const MAX_SPILL_BYTES = 512 * 1024 * 1024;
type Part = Awaited<ReturnType<typeof openOutputSnapshot>>;
type StoredOutput = { path: string; bytes: number; parts: number };
export type SpillLocator = StoredOutput & { root_id: 'temp'; hint: string; raw?: StoredOutput };

/** A single output, written sequentially. Publish the locator only after all parts close. */
export class SpillStore {
  private readonly id = globalThis.crypto.randomUUID();
  private readonly parts: Part[] = [];
  private readonly hash = createHasherSync('SHA-256');
  private checksum?: Part;
  private current?: Part;
  private written = 0;
  private total = 0;
  private validator: TextDecoder | null = new TextDecoder('utf8', { fatal: true });
  private readable?: SpillStore;
  private readonly dataDir: string;
  private readonly sessionId: string;
  constructor(dataDir: string, sessionId: string) {
    this.dataDir = dataDir;
    this.sessionId = sessionId;
  }

  async write(bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (this.total + bytes.length > MAX_SPILL_BYTES) throw new Error('Temporary output limit exceeded');
    if (this.validator) {
      try {
        for (let i = 0; i < bytes.length; i += 65_536) {
          this.validator.decode(bytes.subarray(i, i + 65_536), { stream: true });
        }
      } catch { this.validator = null; }
    }
    let start = 0;
    while (start < bytes.length) {
      signal?.throwIfAborted();
      if (!this.current) {
        this.current = await openOutputSnapshot(this.dataDir, this.sessionId, this.id, this.parts.length + 1);
        this.parts.push(this.current);
        this.written = 0;
      }
      // A scalar may straddle both a part boundary and two input chunks.
      let end = start + Math.max(0, PART_BYTES - this.written);
      while (end < bytes.length && this.written + end - start < PART_BYTES + 3 && (bytes[end]! & 0xc0) === 0x80) end++;
      end = Math.min(end, bytes.length);
      if (end > start) {
        signal?.throwIfAborted();
        const chunk = bytes.subarray(start, end);
        this.hash.update(chunk);
        await this.current.handle.writeFile(chunk);
        this.total += end - start;
        this.written += end - start;
        start = end;
      }
      if (start < bytes.length) {
        await this.current.handle.close();
        this.current = undefined;
      }
    }
  }

  async finish(signal?: AbortSignal): Promise<SpillLocator> {
    await this.current?.handle.close();
    this.current = undefined;
    signal?.throwIfAborted();
    if (!this.parts.length || !this.parts.every(part => part.isCurrent())) throw new Error('Output snapshot unavailable');
    // Keep integrity metadata local. Neither the serialized result nor its read hint needs the digest.
    this.checksum = await openOutputSnapshot(this.dataDir, this.sessionId, this.id, 'sha256');
    try { await this.checksum.handle.writeFile(this.hash.digestHex(), { signal }); }
    finally { await this.checksum.handle.close(); }
    signal?.throwIfAborted();
    if (!this.checksum.isCurrent()) throw new Error('Output checksum unavailable');
    const stored = { path: this.parts[0]!.path, bytes: this.total, parts: this.parts.length };
    try { this.validator?.decode(); } catch { this.validator = null; }
    if (!this.validator) {
      // The workspace reader accepts strict UTF-8 only. Keep the exact bytes
      // and offer a separately identified text copy with replacement characters.
      this.readable = new SpillStore(this.dataDir, this.sessionId);
      try {
        const encoder = new TextEncoder();
        for (const part of this.parts) {
          signal?.throwIfAborted();
          await this.readable.write(encoder.encode(await part.readText()), signal);
        }
        const text = await this.readable.finish(signal);
        return { ...text, raw: stored, hint: 'Invalid UTF-8 replaced in this text copy. Original bytes in raw. ' + text.hint };
      } catch {
        await this.readable.discard();
        this.readable = undefined;
        signal?.throwIfAborted();
        return { root_id: 'temp', ...stored, hint: 'Original binary output saved. The text reader cannot decode this file.' };
      }
    }
    return {
      root_id: 'temp', ...stored,
      hint: READ_HINT
        + (this.parts.length > 1 ? ' Then replace .1.txt with .2.txt and so on through parts.' : ''),
    };
  }

  async discard(): Promise<void> {
    await this.current?.handle.close().catch(() => undefined);
    await this.readable?.discard();
    this.checksum?.remove();
    for (const part of this.parts) part.remove();
  }

  async save(text: string, signal: AbortSignal): Promise<SpillLocator> {
    try {
      const encoder = new TextEncoder();
      for (let start = 0; start < text.length;) {
        let end = Math.min(text.length, start + 64 * 1024);
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
        await this.write(encoder.encode(text.slice(start, end)), signal);
        start = end;
      }
      return await this.finish(signal);
    } catch (error) {
      await this.discard();
      throw error;
    }
  }
}

function storedOutput(value: unknown): value is StoredOutput {
  const item = value as StoredOutput | null;
  return typeof item?.path === 'string'
    && /^tool-output\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.1\.txt$/.test(item.path)
    && Number.isSafeInteger(item.bytes) && item.bytes > 0 && item.bytes <= MAX_SPILL_BYTES
    && Number.isSafeInteger(item.parts) && item.parts > 0 && item.parts <= MAX_SPILL_BYTES / PART_BYTES
    && item.bytes <= item.parts * (PART_BYTES + 3) && item.bytes > (item.parts - 1) * PART_BYTES;
}

type BranchCopy = { text: string; blockId: string; recordedAt: number };

async function copyReceipt(dataDir: string, session: string, id: string, copy: BranchCopy, expected: string, signal?: AbortSignal) {
  const bytes = Buffer.byteLength(copy.text);
  if (!bytes || bytes > PART_BYTES) return null;
  const locator: SpillLocator = { root_id: 'temp', path: `tool-output/${id}.1.txt`, bytes, parts: 1, hint: READ_HINT };
  try {
    if (await currentOutputSnapshot(dataDir, session, locator, signal, expected)) return locator;
    return null;
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') return null;
  }
  const part = await openOutputSnapshot(dataDir, session, id, 1);
  try {
    try {
      signal?.throwIfAborted();
      await part.handle.writeFile(copy.text, { signal });
      // A branch inherits the original expiry even when first opened much later.
      const created = new Date(copy.recordedAt);
      await part.handle.utimes(created, created);
    } finally { await part.handle.close(); }
    signal?.throwIfAborted();
    if (!part.isCurrent() || !await currentOutputSnapshot(dataDir, session, locator, signal, expected)) return null;
    return locator;
  } catch (error) {
    part.remove();
    throw error;
  }
}

/** Never resolve a copied locator in its source session. Repeated and concurrent
 * loads derive the same private name from the new random block ID and its bytes. */
export function createOutputRestorer(dataDir: string) {
  const pending = new Map<string, Promise<SpillLocator | null>>();
  return async (session: string, locator: unknown, copy?: BranchCopy, signal?: AbortSignal): Promise<SpillLocator | null> => {
    const item = locator as SpillLocator;
    if (!session.trim() || !dataDir || signal?.aborted || !storedOutput(item) || item.root_id !== 'temp'
      || typeof item.hint !== 'string' || (item.raw !== undefined && !storedOutput(item.raw))) return null;
    try {
      if (!copy) {
        return await currentOutputSnapshot(dataDir, session, item, signal)
          && (!item.raw || await currentOutputSnapshot(dataDir, session, item.raw, signal)) ? item : null;
      }
      const age = Date.now() - copy.recordedAt;
      if (item.raw || !copy.blockId || !Number.isSafeInteger(copy.recordedAt) || age < 0 || age >= OUTPUT_MAX_AGE_MS
        || item.bytes > PART_BYTES || item.hint !== READ_HINT || copy.text.length > PART_BYTES) return null;
      const expected = sha256Hex(copy.text);
      const hash = sha256Hex(JSON.stringify([session, copy.blockId, item.path, expected]));
      const id = [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-');
      const active = pending.get(id);
      if (active) {
        const restored = await active;
        return signal?.aborted ? null : restored;
      }
      const task = copyReceipt(dataDir, session, id, copy, expected, signal);
      pending.set(id, task);
      try { return await task; } finally { pending.delete(id); }
    } catch { return null; }
  };
}

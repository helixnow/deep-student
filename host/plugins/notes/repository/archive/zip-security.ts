// Pure ZIP bomb safety validation, entry enumeration, symlink rejection,
// CRC32 checksum verification, and bounded inflation budgets.
import type JSZip from 'jszip';
import { decodeUtf8Lossy } from '../../../../platform/util/utf8.ts';
import {
  filesystem,
  MAX_ARCHIVE_ENTRIES,
  MAX_IMPORT_TEXT_BYTES,
  MAX_TOTAL_ARCHIVE_TEXT_BYTES,
  message,
  validation,
} from '../export-common.ts';
import { decodeJson } from '../json.ts';

export interface ArchiveEntry {
  name: string;
  /** Inflates at most `limit` bytes, failing with `overflow` past it; header sizes can lie. */
  bytes: (limit: number, overflow: string) => Promise<Uint8Array>;
  size: number;
  compressedSize: number;
  crc32: number | null;
}

/** Same per-entry ratio cap as backup imports (`backup/src/zip.ts` MAX_ARCHIVE_COMPRESSION_RATIO). */
export const MAX_ATTACHMENT_COMPRESSION_RATIO = 200;
/** Small attachments may compress past the ratio (blank images, SVG) and stay importable up to this size. */
export const ATTACHMENT_RATIO_FLOOR_BYTES = 1024 * 1024;

export interface AttachmentLimits {
  readonly entryBytes: number;
  readonly totalBytes: number;
}

export const DEFAULT_ATTACHMENT_LIMITS: AttachmentLimits = {
  entryBytes: 1024 * 1024 * 1024,
  totalBytes: 8 * 1024 * 1024 * 1024,
};

/**
 * Bounds what one archive import may inflate into attachments, counted on the actual
 * decompressed bytes.
 * RUST-FIX(RF-W10-notes-import-attachment-inflate-limits): notes_exporter.rs copies every
 * attachment entry with no size, ratio or total bound.
 */
export class AttachmentBudget {
  private used = 0;
  private readonly limits: AttachmentLimits;

  constructor(limits: AttachmentLimits = DEFAULT_ATTACHMENT_LIMITS) {
    this.limits = limits;
  }

  async read(entry: Pick<ArchiveEntry, 'name' | 'compressedSize' | 'bytes'>): Promise<Uint8Array> {
    const ratioLimit = Math.max(entry.compressedSize * MAX_ATTACHMENT_COMPRESSION_RATIO, ATTACHMENT_RATIO_FLOOR_BYTES);
    const entryLimit = Math.min(ratioLimit, this.limits.entryBytes);
    const remaining = this.limits.totalBytes - this.used;
    const bytes = remaining < entryLimit
      ? await entry.bytes(remaining, 'Archive attachments exceed total size limit')
      : await entry.bytes(entryLimit, `Archive attachment exceeds size limit: ${entry.name}`);
    this.used += bytes.length;
    return bytes;
  }
}

export class TextInflationBudget {
  private used = 0;
  private readonly maxTotalBytes: number;

  constructor(maxTotalBytes: number = MAX_TOTAL_ARCHIVE_TEXT_BYTES) {
    this.maxTotalBytes = maxTotalBytes;
  }

  // Reserve each indexed member once, including members already verified on a prior run.
  reserve(entry: ArchiveEntry): void {
    if (entry.size > MAX_IMPORT_TEXT_BYTES) validation('Archive JSON exceeds size limit');
    this.used += entry.size;
    if (this.used > this.maxTotalBytes) validation('Archive text entries exceed total size limit');
  }

  async read(entry: ArchiveEntry, perEntryMaxBytes: number, perEntryOverflow: string): Promise<Uint8Array> {
    if (entry.size > perEntryMaxBytes) validation(perEntryOverflow);
    const ratioLimit = Math.max(entry.compressedSize * MAX_ATTACHMENT_COMPRESSION_RATIO, ATTACHMENT_RATIO_FLOOR_BYTES);
    const boundedPerEntry = Math.min(perEntryMaxBytes, Math.max(ratioLimit, 16 * 1024 * 1024));
    const remaining = this.maxTotalBytes - this.used;
    if (remaining <= 0) validation('Archive text entries exceed total size limit');
    const bytes = remaining < boundedPerEntry
      ? await entry.bytes(remaining, 'Archive text entries exceed total size limit')
      : await entry.bytes(boundedPerEntry, perEntryOverflow);
    this.used += bytes.length;
    return bytes;
  }
}

interface InflateStream {
  on(event: 'data', callback: (chunk: Uint8Array) => void): InflateStream;
  on(event: 'end', callback: () => void): InflateStream;
  on(event: 'error', callback: (error: Error) => void): InflateStream;
  resume(): InflateStream;
  pause(): InflateStream;
}

/** JSZip `internalStream` (runtime API, missing from its typings) with a running byte count. */
function inflateBounded(file: JSZip.JSZipObject, limit: number, overflow: string, declared: number): Promise<Uint8Array> {
  const stream = (file as unknown as { internalStream(type: 'uint8array'): InflateStream }).internalStream('uint8array');
  return new Promise((resolve, reject) => {
    // Indexed JSON entries supply an exact, budgeted size. Fill a single buffer as chunks arrive.
    const output = limit > 0 && limit <= MAX_IMPORT_TEXT_BYTES && limit === declared
      ? new Uint8Array(limit) : null;
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;
    stream.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > limit) {
        settled = true;
        stream.pause();
        try { validation(overflow); } catch (error) { reject(error); }
        return;
      }
      if (output) output.set(chunk, total - chunk.length);
      else chunks.push(chunk);
    });
    stream.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      if (output) { resolve(output.subarray(0, total)); return; }
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
      }
      resolve(out);
    });
    stream.resume();
  });
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32Of(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function readArchiveJson(entry: ArchiveEntry, textBudget: TextInflationBudget): Promise<unknown> {
  return textBudget.read(entry, MAX_IMPORT_TEXT_BYTES, 'Archive JSON exceeds size limit').then((bytes) => {
    try {
      return decodeJson(decodeUtf8Lossy(bytes));
    } catch (error) {
      validation(`Invalid archive JSON: ${message(error)}`);
    }
  });
}

const UNIX_S_IFMT = 0o170000;
const UNIX_S_IFLNK = 0o120000;

export function isZipSymlinkEntry(file: Pick<JSZip.JSZipObject, 'unixPermissions'>): boolean {
  const perms = file.unixPermissions;
  if (typeof perms !== 'number' || !Number.isFinite(perms)) return false;
  return (perms & UNIX_S_IFMT) === UNIX_S_IFLNK;
}

export function entriesOf(zip: JSZip, maxEntries: number = MAX_ARCHIVE_ENTRIES): ArchiveEntry[] {
  const allEntries = Object.values(zip.files);
  if (allEntries.length > maxEntries) {
    validation(`Archive exceeds maximum entry count limit (${maxEntries})`);
  }
  for (const file of allEntries) {
    if (isZipSymlinkEntry(file)) {
      validation(`Archive contains symbolic link entry: ${file.name}`);
    }
  }
  return allEntries
    .filter((file) => !file.dir)
    .map((file) => {
      const data = (file as unknown as {
        _data?: { uncompressedSize?: number; compressedSize?: number; crc32?: number };
      })._data;
      const size = data?.uncompressedSize ?? 0;
      const expected = data?.crc32 ?? null;
      return {
        name: file.name,
        size,
        compressedSize: data?.compressedSize ?? 0,
        crc32: expected,
        bytes: async (limit: number, overflow: string) => {
          const bytes = await inflateBounded(file, limit, overflow, size);
          if (expected !== null && crc32Of(bytes) !== expected >>> 0) {
            filesystem(`Zip read error: invalid checksum for ${file.name}`);
          }
          if (bytes.length !== size) {
            filesystem(`Zip read error: size mismatch for ${file.name}`);
          }
          return bytes;
        },
      };
    });
}

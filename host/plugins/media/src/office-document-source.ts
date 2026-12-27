import type { Context } from '@deepseek-ai/cordis';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, relative } from 'node:path';
import { AppError, CommandError } from '../../../platform/errors/api.ts';
import type { FileOperations, FilesService, RandomAccessFile } from '../../../platform/files/api.ts';
import { decodeOfficeBytes } from '../../../platform/native/office/libreoffice-runtime.ts';
import { memoryZipSource, ZipFileReader, ZipReader, type ZipByteSource } from '../../../platform/zip/index.ts';
import type { VfsDatabase } from '../../vfs/api.ts';
import { xmlTokens } from './document-xml.ts';
import { MAX_PACKAGE_BYTES, MAX_PART_BYTES, MAX_PARTS } from './office-fidelity.ts';
import { MAX_DOCUMENT_BYTES, type OfficeSourceRequest } from './office-document-request.ts';
import { getFileBlobPath } from './vfs-blob-path.ts';

const SLIDE_ARCHIVE_LIMITS = { maxEntries: MAX_PARTS, maxCentralDirectoryBytes: MAX_PART_BYTES };

function invalid(): never {
  throw new CommandError(AppError.validation('OFFICE_INVALID_REQUEST'));
}

interface Source {
  alias?: string;
  open: () => Promise<ZipByteSource | RandomAccessFile>;
}

export interface OfficeConversionInput {
  alias?: string;
  prepare: (signal: AbortSignal) => Promise<OfficeSnapshotFile>;
}

async function describeSource(ctx: Context, request: OfficeSourceRequest, maxInputBytes: number): Promise<Source> {
  if ('base64' in request) {
    const limit = Math.min(MAX_DOCUMENT_BYTES, maxInputBytes);
    if (request.base64.length > 4 * Math.ceil(limit / 3)) invalid();
    return {
      async open() {
        const bytes = decodeOfficeBytes(request.base64, limit);
        if (!bytes) invalid();
        return memoryZipSource(bytes);
      },
    };
  }
  const files = ctx.get('files') as FilesService | undefined;
  if (!files) invalid();
  let scope: FileOperations = files;
  let path: string;
  let name: string;
  if ('path' in request) {
    if (extname(request.path).toLowerCase() !== '.' + request.format) invalid();
    path = name = request.path;
  } else {
    const db = ctx.get('vfsDatabase') as VfsDatabase | undefined;
    if (!db) invalid();
    const blobPath = getFileBlobPath(db, request.fileId);
    if (!blobPath) invalid();
    path = blobPath;
    const blobs = files.scope(db.blobsDir());
    scope = blobs;
    name = relative(blobs.root, path);
  }
  const { kind, size, modifiedMs, createdMs } = await scope.stat(name);
  if (kind !== 'file' || size < 4 || size > maxInputBytes) invalid();
  return {
    // Metadata can merge pending reads, but never validates a completed preview.
    alias: JSON.stringify([request.format, path, size, modifiedMs, createdMs]),
    open: async () => {
      const source = await scope.openFile(name);
      if (source.size === size) return source;
      await source.close();
      invalid();
    },
  };
}

function checkMagic(chunk: Uint8Array): void {
  if (chunk[0] !== 0x50 || chunk[1] !== 0x4b || chunk[2] !== 3 || chunk[3] !== 4) invalid();
}

export interface OfficeSnapshotFile {
  directory: string;
  inputPath: string;
  key: string;
}

// Hash the exact private snapshot handed to the converter. Neither a later path
// replacement nor a VFS update can change the input after the fidelity check.
async function snapshot(source: ZipByteSource, format: string, signal: AbortSignal): Promise<OfficeSnapshotFile> {
  const hash = createHash('sha256').update(format + '\0convert\0');
  async function* chunks() {
    const block = 1024 * 1024;
    for (let offset = 0; offset < source.size; offset += block) {
      signal.throwIfAborted();
      const length = Math.min(block, source.size - offset);
      const chunk = await source.read(offset, length);
      if (chunk.length !== length) invalid();
      if (!offset) checkMagic(chunk);
      hash.update(chunk);
      yield chunk;
    }
    if ((await source.read(source.size, 1)).length) invalid();
  }
  const directory = await mkdtemp(join(tmpdir(), 'dstu-office-'));
  try {
    const inputPath = join(directory, 'source.' + format);
    await writeFile(inputPath, chunks(), { flag: 'wx', mode: 0o600, signal });
    if (format === 'pptx') {
      const zip = await ZipFileReader.open(inputPath, SLIDE_ARCHIVE_LIMITS);
      try { await checkSlides(zip, signal); }
      finally { await zip.close(); }
    }
    return { directory, inputPath, key: hash.digest('hex') };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function prepareOfficeSource(
  ctx: Context, request: OfficeSourceRequest, maxInputBytes: number, signal: AbortSignal,
): Promise<Uint8Array | OfficeConversionInput> {
  const source = await describeSource(ctx, request, maxInputBytes);
  signal.throwIfAborted();
  if (request.op === 'convert') {
    // Opening, decoding, hashing and staging all consume a conversion slot.
    return {
      ...(source.alias && { alias: source.alias }),
      prepare: async signal => {
        const handle = await source.open();
        let staged: OfficeSnapshotFile | undefined;
        try {
          staged = await snapshot(handle, request.format, signal);
          return staged;
        } finally {
          if ('close' in handle) {
            try { await handle.close(); }
            catch (error) {
              if (staged) await rm(staged.directory, { recursive: true, force: true });
              throw error;
            }
          }
        }
      },
    };
  }

  // The interactive editor accepts bytes only. Read from the confined handle
  // once, without sending the source over IPC or base64-encoding it.
  const handle = await source.open();
  try {
    signal.throwIfAborted();
    const bytes = await handle.read(0, handle.size);
    if (bytes.length !== handle.size || (await handle.read(handle.size, 1)).length) invalid();
    checkMagic(bytes);
    if (request.format === 'pptx') {
      await checkSlides(await ZipReader.open(memoryZipSource(bytes), SLIDE_ARCHIVE_LIMITS), signal);
    }
    return bytes;
  } finally {
    if ('close' in handle) await handle.close();
  }
}

// Impress can omit an entire equation shape in the preview, PDF and saved copy.
// Check actual DrawingML math, including AlternateContent choices, before either engine runs.
async function checkSlides(zip: Pick<ZipReader, 'entries' | 'readEntry'>, signal: AbortSignal): Promise<void> {
  let remaining = MAX_PACKAGE_BYTES;
  for (const entry of zip.entries) {
    if (!/^ppt\/slides\/[^/]+\.xml$/i.test(entry.name)) continue;
    signal.throwIfAborted();
    if (entry.size > remaining || entry.size > MAX_PART_BYTES) invalid();
    remaining -= entry.size;
    const data = await zip.readEntry(entry);
    const encoding = data[0] === 0xff ? 'utf-16le' : data[0] === 0xfe ? 'utf-16be' : 'utf-8';
    const slide = new TextDecoder(encoding).decode(data);
    if (!slide.includes('oMath')) continue;
    let mathDepth = 0;
    for (const token of xmlTokens(slide)) {
      if (token.local === 'm') mathDepth += token.kind === 'start' ? 1 : -1;
      if (mathDepth > 0 && token.kind === 'start' && token.local === 'oMath') {
        throw new CommandError(AppError.configuration('OFFICE_UNSUPPORTED_CONTENT'));
      }
    }
  }
}

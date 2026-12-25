/**
 * Image resolution (`notes_assets` / VFS base64 loading), portable DOCX ZIP PNG extraction
 * (including streaming GP Bit 3 Data Descriptors), and image block rendering.
 */
import { AlignmentType, ImageRun, Paragraph } from 'docx';
import type { NativeOfficeWriter } from '../../../../platform/native/office/api.ts';
import {
  errorText, field, sanitizedStrField, strField, type JsonObject, type NotesExportDocxDeps,
} from './spec-utils.ts';
import { bodyRun } from './styles.ts';

export interface ExtractedPng { png: Uint8Array; width: number; height: number; }
interface CentralEntry { name: string; flags: number; method: number; compressedSize: number; localOffset: number; }
interface LocalHeader { flags: number; method: number; compressedSize: number; nameLen: number; dataStart: number; }

const ZIP_EOCD_SIG = 0x0605_4b50;
const ZIP_CENTRAL_SIG = 0x0201_4b50;
const ZIP_LOCAL_SIG = 0x0403_4b50;
const ZIP_DATA_DESC_SIG = 0x0807_4b50;
const ZIP_FLAG_ENCRYPTED = 0x0001;
const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008;
const PNG_MAGIC = 0x8950_4e47;
const EMU_PER_TWIP = 635;
const EMU_PER_PX = 9525;

/** handout.rs:151-182: fill `data` for local `src` images; failures only warn. */
export async function resolveNoteImages(
  spec: unknown,
  deps: Pick<NotesExportDocxDeps, 'imageAsBase64' | 'warn'>,
): Promise<void> {
  const blocks = field(spec, 'blocks');
  if (!Array.isArray(blocks)) return;
  for (const raw of blocks) {
    if (field(raw, 'type') !== 'image') continue;
    const block = raw as JsonObject;
    const data = field(block, 'data');
    if (typeof data === 'string' && data !== '') continue;
    const src = field(block, 'src');
    if (typeof src !== 'string' || src.startsWith('http://') || src.startsWith('https://')) continue;
    try { block.data = await deps.imageAsBase64(src); }
    catch (error) { deps.warn(`[notes_export_docx] image unavailable: ${src} (${errorText(error)})`); }
  }
}

async function inflateDeflateRaw(compressed: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream !== 'function') return null;
  try {
    const copy = new Uint8Array(compressed.byteLength);
    copy.set(compressed);
    const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch { return null; }
}

function resolveDataDescriptorPayloadEnd(view: DataView, dataStart: number, boundaryEnd: number): number | null {
  for (let p = dataStart; p + 16 <= boundaryEnd; p += 1) {
    if (view.getUint32(p, true) === ZIP_DATA_DESC_SIG && view.getUint32(p + 8, true) === p - dataStart) return p;
  }
  if (boundaryEnd - dataStart >= 12) {
    const pos = boundaryEnd - 12;
    if (view.getUint32(pos + 4, true) === pos - dataStart) return pos;
  }
  return null;
}

async function decodePngCandidate(
  zipBytes: Uint8Array, method: number, dataStart: number, dataEnd: number,
): Promise<ExtractedPng | null> {
  if (dataStart < 0 || dataEnd < dataStart || dataEnd > zipBytes.byteLength) return null;
  const slice = zipBytes.subarray(dataStart, dataEnd);
  let png: Uint8Array | null = null;
  if (method === 0) { png = new Uint8Array(slice.byteLength); png.set(slice); }
  else if (method === 8) { png = await inflateDeflateRaw(slice); }
  if (!png || png.byteLength < 24) return null;
  const pngView = new DataView(png.buffer, png.byteOffset, png.byteLength);
  if (pngView.getUint32(0, false) !== PNG_MAGIC) return null;
  return { png, width: Math.max(1, pngView.getUint32(16, false)), height: Math.max(1, pngView.getUint32(20, false)) };
}

const isDocxPngMediaPath = (name: string): boolean => name.startsWith('word/media/') && name.endsWith('.png');

function readLocalHeader(view: DataView, offset: number, byteLength: number): LocalHeader | null {
  if (offset + 30 > byteLength || view.getUint32(offset, true) !== ZIP_LOCAL_SIG) return null;
  const nameLen = view.getUint16(offset + 26, true);
  const extraLen = view.getUint16(offset + 28, true);
  const dataStart = offset + 30 + nameLen + extraLen;
  if (dataStart > byteLength) return null;
  return {
    flags: view.getUint16(offset + 6, true),
    method: view.getUint16(offset + 8, true),
    compressedSize: view.getUint32(offset + 18, true),
    nameLen,
    dataStart,
  };
}

function parseCentralDirectory(
  zipBytes: Uint8Array, view: DataView, decoder: TextDecoder,
): { entries: CentralEntry[]; centralOffset: number } | null {
  const minPos = Math.max(0, zipBytes.byteLength - 65_557);
  let eocdOffset = -1;
  for (let i = zipBytes.byteLength - 22; i >= minPos; i -= 1) {
    if (view.getUint32(i, true) === ZIP_EOCD_SIG) { eocdOffset = i; break; }
  }
  if (eocdOffset < 0) return null;
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);
  if (entryCount === 0xffff || centralOffset >= zipBytes.byteLength) return null;

  const entries: CentralEntry[] = [];
  let pos = centralOffset;
  for (let idx = 0; idx < entryCount; idx += 1) {
    if (pos + 46 > zipBytes.byteLength || view.getUint32(pos, true) !== ZIP_CENTRAL_SIG) return null;
    const nameLen = view.getUint16(pos + 28, true);
    if (pos + 46 + nameLen > zipBytes.byteLength) return null;
    entries.push({
      name: decoder.decode(zipBytes.subarray(pos + 46, pos + 46 + nameLen)).replace(/\\/g, '/'),
      flags: view.getUint16(pos + 8, true),
      method: view.getUint16(pos + 10, true),
      compressedSize: view.getUint32(pos + 20, true),
      localOffset: view.getUint32(pos + 42, true),
    });
    pos += 46 + nameLen + view.getUint16(pos + 30, true) + view.getUint16(pos + 32, true);
  }
  return { entries, centralOffset };
}

async function extractPngFromCentralDirectory(
  zipBytes: Uint8Array, view: DataView, entries: CentralEntry[], centralOffset: number,
): Promise<ExtractedPng | null> {
  const sortedBoundaries = [...new Set([...entries.map((e) => e.localOffset), centralOffset])].sort((a, b) => a - b);
  for (const entry of entries) {
    if (!isDocxPngMediaPath(entry.name)) continue;
    const local = readLocalHeader(view, entry.localOffset, zipBytes.byteLength);
    if (local === null) return null;
    const combinedFlags = entry.flags | local.flags;
    if ((combinedFlags & ZIP_FLAG_ENCRYPTED) !== 0) return null;

    const nextBoundary = sortedBoundaries.find((offset) => offset > entry.localOffset) ?? centralOffset;
    const hasDataDescriptor = (combinedFlags & ZIP_FLAG_DATA_DESCRIPTOR) !== 0;
    let dataEnd: number | null;
    if (entry.compressedSize > 0 && entry.compressedSize !== 0xffff_ffff) {
      dataEnd = local.dataStart + entry.compressedSize;
    } else if (!hasDataDescriptor) {
      dataEnd = local.dataStart + local.compressedSize;
    } else {
      dataEnd = resolveDataDescriptorPayloadEnd(view, local.dataStart, Math.min(nextBoundary, zipBytes.byteLength));
    }
    if (dataEnd === null || dataEnd > nextBoundary || dataEnd > zipBytes.byteLength) return null;
    return decodePngCandidate(zipBytes, entry.method || local.method, local.dataStart, dataEnd);
  }
  return null;
}

async function extractPngFromLocalHeaders(
  zipBytes: Uint8Array, view: DataView, decoder: TextDecoder,
): Promise<ExtractedPng | null> {
  let cursor = 0;
  for (;;) {
    const local = readLocalHeader(view, cursor, zipBytes.byteLength);
    if (local === null) return null;
    if ((local.flags & ZIP_FLAG_ENCRYPTED) !== 0) return null;
    const name = decoder.decode(zipBytes.subarray(cursor + 30, cursor + 30 + local.nameLen)).replace(/\\/g, '/');
    const hasDataDescriptor = (local.flags & ZIP_FLAG_DATA_DESCRIPTOR) !== 0;

    let dataEnd: number | null;
    let nextEntryPos: number;
    if (!hasDataDescriptor) {
      dataEnd = local.dataStart + local.compressedSize;
      nextEntryPos = dataEnd;
    } else {
      dataEnd = resolveDataDescriptorPayloadEnd(view, local.dataStart, zipBytes.byteLength);
      if (dataEnd === null) return null;
      const hasSig = dataEnd + 16 <= zipBytes.byteLength && view.getUint32(dataEnd, true) === ZIP_DATA_DESC_SIG;
      nextEntryPos = dataEnd + (hasSig ? 16 : 12);
    }
    if (dataEnd > zipBytes.byteLength) return null;
    if (isDocxPngMediaPath(name)) return decodePngCandidate(zipBytes, local.method, local.dataStart, dataEnd);
    cursor = nextEntryPos;
  }
}

/**
 * Extract normalized PNG media bytes & pixel dimensions from a minimal single-image DOCX ZIP.
 * Supports General Purpose Bit 3 (`0x0008` streaming Data Descriptor where local header sizes are 0)
 * via Central Directory resolution and Data Descriptor boundary scanning, while rejecting encrypted entries.
 */
export async function extractFirstPngFromDocxZip(zipBytes: Uint8Array): Promise<ExtractedPng | null> {
  if (zipBytes.byteLength < 22) return null;
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder();
  const directory = parseCentralDirectory(zipBytes, view, decoder);
  return directory !== null
    ? extractPngFromCentralDirectory(zipBytes, view, directory.entries, directory.centralOffset)
    : extractPngFromLocalHeaders(zipBytes, view, decoder);
}

export async function renderImageBlock(
  block: JsonObject, maxWidthTwips: number, writer: Pick<NativeOfficeWriter, 'generateDocx'>,
): Promise<Paragraph[]> {
  const data = strField(block, 'data').trim();
  const alt = sanitizedStrField(block, 'alt');
  const caption = sanitizedStrField(block, 'caption');
  const paragraphs: Paragraph[] = [];

  let extracted: ExtractedPng | null = null;
  if (data !== '') {
    const miniDocx = await writer.generateDocx({ blocks: [{ type: 'image', data, ...(alt ? { alt } : {}) }] });
    extracted = await extractFirstPngFromDocxZip(miniDocx);
  }

  if (extracted === null) {
    paragraphs.push(new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 80, after: caption ? 40 : 120 },
      children: [bodyRun(alt === '' ? '[image]' : `[${alt}]`, { size: 20, color: '71717A' })],
    }));
  } else {
    const maxEmu = Math.max(1, maxWidthTwips) * EMU_PER_TWIP;
    const rawW = extracted.width * EMU_PER_PX;
    const rawH = extracted.height * EMU_PER_PX;
    const finalW = Math.min(rawW, maxEmu);
    const finalH = rawW <= maxEmu ? rawH : Math.max(1, Math.floor((rawH * maxEmu) / rawW));
    paragraphs.push(new Paragraph({
      alignment: AlignmentType.CENTER,
      keepNext: caption !== '',
      spacing: { before: 100, after: caption ? 40 : 120 },
      children: [new ImageRun({ type: 'png', data: extracted.png, transformation: { width: finalW / EMU_PER_PX, height: finalH / EMU_PER_PX } })],
    }));
  }

  if (caption !== '') {
    paragraphs.push(new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 140 },
      children: [bodyRun(caption, { size: 19, italics: true, color: '52525B' })],
    }));
  }
  return paragraphs;
}

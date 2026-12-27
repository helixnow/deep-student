import { posix } from '../../util/path.ts';
import { xmlTokens } from '../../util/xml-tokens.ts';
import { memoryZipSource, type ZipEntry, ZipReader } from '../../zip/core/index.ts';
import { rendersMarkdownTables, wordMathText, type WordMathFormat } from './word-math.ts';

const DOCUMENT_RELATIONS = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument',
]);

// Large text-only documents need no second full XML buffer. Keep just enough
// overlap to recognize a tag split between decompressed chunks.
async function needsAdaptation(zip: ZipReader, entry: ZipEntry, format: WordMathFormat): Promise<boolean> {
  const tables = rendersMarkdownTables(format);
  let hasCell = false;
  const reader = (await zip.openEntry(entry)).getReader();
  const decoder = new TextDecoder();
  let tail = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return false;
      const chunk = tail + decoder.decode(value, { stream: true });
      if (tables && chunk.includes('<w:tc')) hasCell = true;
      if (chunk.includes('oMath') || (hasCell && chunk.includes('<w:br'))) {
        await reader.cancel();
        return true;
      }
      tail = chunk.slice(-4);
    }
  } finally {
    reader.releaseLock();
  }
}

async function readPart(zip: ZipReader, path: string, limit: number, format?: WordMathFormat): Promise<string | null> {
  const entry = zip.find(path);
  if (!entry || entry.size > limit) return null;
  if (format && entry.size > 1024 * 1024 && !await needsAdaptation(zip, entry, format)) return null;
  return new TextDecoder('utf-8', { fatal: true }).decode(await zip.readEntry(entry));
}

async function mainPart(zip: ZipReader): Promise<string> {
  const rels = await readPart(zip, '_rels/.rels', 4 * 1024 * 1024);
  if (rels) {
    for (const t of xmlTokens(rels)) {
      if (t.kind === 'start' && t.local === 'Relationship' && DOCUMENT_RELATIONS.has(t.attrs.Type ?? '')
        && t.attrs.Target && t.attrs.TargetMode !== 'External') {
        return posix.resolve('/', t.attrs.Target).slice(1);
      }
    }
  }
  return 'word/document.xml';
}

/** Give the text engine ordinary runs for equations it would otherwise omit.
 * Keep the original package intact for the editor, downloads and metadata. */
export async function wordReaderInput(bytes: Uint8Array, format: WordMathFormat = 'text'): Promise<Uint8Array> {
  let zip: ZipReader;
  let path: string;
  let xml: string | null;
  try {
    zip = await ZipReader.open(memoryZipSource(bytes), { maxEntries: 10_000, maxCentralDirectoryBytes: 16 * 1024 * 1024 });
    path = await mainPart(zip);
    xml = await readPart(zip, path, 100 * 1024 * 1024, format);
  } catch {
    // Keep native diagnostics for invalid packages and unsupported encodings.
    return bytes;
  }
  if (!xml) return bytes;
  const converted = wordMathText(xml, format);
  if (converted === xml) return bytes;
  const { default: JSZip } = await import('jszip');
  const copy = await JSZip.loadAsync(bytes);
  // Preserve each compression method so unrelated media can pass through as-is.
  for (const entry of zip.entries) {
    const file = copy.file(entry.name);
    if (file) file.options.compression = entry.method === 0 ? 'STORE' : 'DEFLATE';
  }
  copy.file(path, converted, { createFolders: false, compression: 'DEFLATE' });
  return copy.generateAsync({ type: 'uint8array' });
}

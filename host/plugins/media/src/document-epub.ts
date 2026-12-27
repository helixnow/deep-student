/** `dstu-docs/src/document_parser.rs` EPUB extraction: container.xml → OPF metadata/spine → chapter text. */
import { rustTrim } from './transcript.ts';
import { zipDirectory, zipEntryData, type ZipDirectoryEntry } from './zip.ts';
import { ParsingError } from './document-errors.ts';
import {
  MAX_DECOMPRESSED_SIZE, MAX_FILES_IN_ARCHIVE, MAX_SINGLE_ENTRY_SIZE, checkFileSize, checkZipBomb,
} from './document-guards.ts';
import { htmlToText } from './document-xml.ts';
import { epubFindRootFile, epubParseOpf } from './epub-structure.ts';

function normalizeEpubPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

// Keep directory records, never the expanded images, fonts and audio of an entire book.
function openEpub(bytes: Uint8Array) {
  const entries = zipDirectory(bytes);
  if (entries === null) {
    throw new ParsingError('EpubParsingError', '无法打开EPUB ZIP: invalid Zip archive');
  }
  const files = new Map<string, ZipDirectoryEntry>();
  const lowerFiles = new Map<string, ZipDirectoryEntry>();
  const unread = new Set<ZipDirectoryEntry>();
  for (const entry of entries) {
    if (entry.name.endsWith('/')) continue;
    unread.add(entry);
    const name = entry.name.replace(/\\/g, '/');
    const normalized = normalizeEpubPath(name);
    files.set(name, entry);
    if (!files.has(normalized)) files.set(normalized, entry);
    const lower = normalized.toLowerCase();
    if (!lowerFiles.has(lower)) lowerFiles.set(lower, entry);
  }
  const find = (name: string) => files.get(name) ?? lowerFiles.get(name.toLowerCase());
  const read = (entry: ZipDirectoryEntry): Buffer => {
    unread.delete(entry);
    let content: Buffer | null;
    try { content = zipEntryData(bytes, entry, MAX_SINGLE_ENTRY_SIZE); }
    catch { content = null; }
    if (content === null) throw new ParsingError('EpubParsingError', `无法读取EPUB ZIP 条目: ${entry.name}`);
    return content;
  };
  const required = (name: string) => {
    const entry = find(name);
    if (!entry) throw new ParsingError('EpubParsingError', `EPUB 中未找到 ${name}: file not found`);
    return decodeXml(read(entry));
  };
  // The size guard skips unreadable entries. Keep rejecting malformed archives
  // even when the damaged entry isn't referenced by the spine.
  const verifyRemaining = () => {
    for (const entry of unread) read(entry);
  };
  return { find, read, required, verifyRemaining };
}

function decodeXml(content: Uint8Array): string {
  // Each XML part has its own encoding. Only a leading BOM overrides lenient UTF-8.
  const encoding = content[0] === 0xff && content[1] === 0xfe ? 'utf-16le'
    : content[0] === 0xfe && content[1] === 0xff ? 'utf-16be' : 'utf-8';
  return new TextDecoder(encoding, { fatal: false }).decode(content);
}

/** `extract_epub_pages_from_bytes`：第一页为元信息（标题/作者），其后每个 spine 条目一页。 */
export function extractEpubPagesFromBytes(bytes: Uint8Array, warn: (message: string) => void): string[] {
  checkFileSize(bytes.length);
  checkZipBomb(bytes, 'book.epub', warn);
  const book = openEpub(bytes);
  const opfPath = normalizeEpubPath(epubFindRootFile(book.required('META-INF/container.xml')));
  const slash = opfPath.lastIndexOf('/');
  const opfDir = slash >= 0 ? opfPath.slice(0, slash + 1) : '';
  const { metadata, spineHrefs } = epubParseOpf(book.required(opfPath), MAX_FILES_IN_ARCHIVE);

  const pages: string[] = [];
  let header = '';
  const title = metadata.get('title');
  if (title !== undefined && title !== '') header += `# ${title}\n\n`;
  const creator = metadata.get('creator');
  if (creator !== undefined && creator !== '') header += `作者: ${creator}\n\n`;
  header = rustTrim(header);
  if (header !== '') pages.push(header);

  // Several spine references can resolve to one ZIP entry. Render it once,
  // but charge its actual size for every occurrence in the joined document.
  const chapters = new Map<ZipDirectoryEntry, { size: number; text: string }>();
  let remaining = MAX_DECOMPRESSED_SIZE - Buffer.byteLength(header);
  for (const href of spineHrefs) {
    const rawPath = href.split(/[?#]/, 1)[0] ?? '';
    let decoded = rawPath;
    try { decoded = decodeURIComponent(rawPath); }
    catch { decoded = rawPath; }
    const fullPath = decoded.startsWith('/')
      ? normalizeEpubPath(decoded)
      : normalizeEpubPath(`${opfDir}${decoded}`);
    if (fullPath === '') continue;
    const entry = book.find(fullPath);
    if (!entry) continue;
    let chapter = chapters.get(entry);
    if (!chapter) {
      const content = book.read(entry);
      chapter = { size: content.length, text: rustTrim(htmlToText(decodeXml(content))) };
      chapters.set(entry, chapter);
    }
    remaining -= chapter.size;
    if (chapter.text !== '' && pages.length > 0) remaining -= 2; // Paragraph separator between pages.
    if (remaining < 0) throw new ParsingError('ZipBombDetected', 'EPUB 章节累计大小超过解压上限');
    if (chapter.text !== '') pages.push(chapter.text);
  }
  book.verifyRemaining();
  return pages;
}

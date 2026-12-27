/** EPUB extraction: container.xml → OPF metadata/spine → chapter text. */
import { zipDirectory, zipEntryData, zipEntryMatches, type ZipDirectoryEntry } from './zip.ts';
import { ParsingError } from './document-errors.ts';
import {
  MAX_DECOMPRESSED_SIZE, MAX_FILES_IN_ARCHIVE, MAX_SINGLE_ENTRY_SIZE, checkFileSize, checkZipBomb,
} from './document-guards.ts';
import {
  decodeEpubXml, epubChapterText, epubDirectory, epubFindRootFile, epubHeader, epubPages, epubParseOpf,
  epubReference, normalizeEpubPath,
} from './epub-structure.ts';

// Keep directory records, never the expanded images, fonts and audio of an entire book.
function openEpub(bytes: Uint8Array) {
  const entries = zipDirectory(bytes);
  if (entries === null) {
    throw new ParsingError('EpubParsingError', '无法打开EPUB ZIP: invalid Zip archive');
  }
  const directory = epubDirectory(entries);
  const unread = new Set(entries.filter(entry => !entry.name.endsWith('/')));
  const read = (entry: ZipDirectoryEntry): Buffer => {
    unread.delete(entry);
    if (entry.flags & 1) throw new ParsingError('EncryptedDocument', 'EPUB ZIP 条目受保护，无法读取');
    let content: Buffer | null;
    try { content = zipEntryData(bytes, entry, MAX_SINGLE_ENTRY_SIZE); }
    catch { content = null; }
    if (content === null) throw new ParsingError('EpubParsingError', `无法读取EPUB ZIP 条目: ${entry.name}`);
    if (!zipEntryMatches(entry, content)) {
      throw new ParsingError('EpubParsingError', `EPUB ZIP 条目大小或 CRC 校验失败: ${entry.name}`);
    }
    return content;
  };
  const encryption = directory.find('META-INF/encryption.xml');
  if (encryption) directory.markEncrypted(decodeEpubXml(read(encryption)));
  const xml = (name: string) => decodeEpubXml(read(directory.required(name)));
  // The size guard skips unreadable entries. Keep rejecting malformed archives
  // even when the damaged entry isn't referenced by the spine.
  const verifyRemaining = () => {
    for (const entry of unread) read(entry);
  };
  return { required: directory.required, read, xml, verifyRemaining };
}

/** Metadata precedes the spine pages only when there is extractable chapter text. */
export function extractEpubPagesFromBytes(bytes: Uint8Array, warn: (message: string) => void): string[] {
  checkFileSize(bytes.length);
  checkZipBomb(bytes, 'book.epub', warn);
  const book = openEpub(bytes);
  const opfPath = normalizeEpubPath(epubFindRootFile(book.xml('META-INF/container.xml')));
  const { metadata, spineHrefs } = epubParseOpf(book.xml(opfPath), MAX_FILES_IN_ARCHIVE);
  const header = epubHeader(metadata);
  const pages: string[] = [];

  // Several spine references can resolve to one ZIP entry. Render it once,
  // but charge its actual size for every occurrence in the joined document.
  const chapters = new Map<ZipDirectoryEntry, { size: number; text: string }>();
  let remaining = MAX_DECOMPRESSED_SIZE - Buffer.byteLength(header);
  for (const href of spineHrefs) {
    const entry = book.required(epubReference(href, opfPath));
    let chapter = chapters.get(entry);
    if (!chapter) {
      const content = book.read(entry);
      chapter = { size: content.length, text: epubChapterText(decodeEpubXml(content, true)) };
      chapters.set(entry, chapter);
    }
    remaining -= chapter.size;
    if (chapter.text !== '' && (header || pages.length)) remaining -= 2; // Paragraph separator between pages.
    if (remaining < 0) throw new ParsingError('ZipBombDetected', 'EPUB 章节累计大小超过解压上限');
    if (chapter.text !== '') pages.push(chapter.text);
  }
  book.verifyRemaining();
  return epubPages(header, pages);
}

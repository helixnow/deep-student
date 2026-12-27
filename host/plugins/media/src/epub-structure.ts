import { rustTrim } from './transcript.ts';
import { ParsingError } from './document-errors.ts';
import { htmlToText, xmlTokens } from './document-xml.ts';

export function epubFindRootFile(containerXml: string): string {
  for (const token of xmlTokens(containerXml)) {
    if (token.kind === 'start' && token.local === 'rootfile') {
      const path = token.attrs['full-path'];
      if (path !== undefined) return path;
    }
  }
  throw new ParsingError('EpubParsingError', 'container.xml 中未找到 rootfile');
}

export function epubParseOpf(opfContent: string, maxItems = Infinity): {
  metadata: Map<string, string>;
  spineHrefs: string[];
} {
  const metadata = new Map<string, string>();
  const manifest = new Map<string, string>();
  const spineIdrefs: string[] = [];
  let section: 'none' | 'metadata' | 'manifest' | 'spine' = 'none';
  let currentMetaTag: string | null = null;

  for (const token of xmlTokens(opfContent)) {
    if (token.kind === 'start') {
      switch (token.local) {
        case 'metadata': section = 'metadata'; break;
        case 'manifest': section = 'manifest'; break;
        case 'spine': section = 'spine'; break;
        case 'title':
        case 'creator':
        case 'language':
        case 'description':
        case 'publisher':
          if (section === 'metadata') currentMetaTag = token.local;
          break;
        case 'item':
          if (section === 'manifest') {
            const id = token.attrs.id ?? '';
            const href = token.attrs.href ?? '';
            if (id !== '' && href !== '') manifest.set(id, href);
            if (manifest.size > maxItems) throw new ParsingError('ZipBombDetected', 'EPUB 清单条目超过上限');
          }
          break;
        case 'itemref':
          if (section === 'spine') {
            if (spineIdrefs.length >= maxItems) throw new ParsingError('ZipBombDetected', 'EPUB 章节条目超过上限');
            spineIdrefs.push(token.attrs.idref ?? '');
          }
          break;
        default:
          break;
      }
    } else if (token.kind === 'text') {
      if (currentMetaTag !== null) {
        const text = rustTrim(token.text);
        if (text !== '') metadata.set(currentMetaTag, text);
      }
    } else {
      if (token.local === 'metadata' || token.local === 'manifest' || token.local === 'spine') {
        section = 'none';
      }
      currentMetaTag = null;
    }
  }

  const spineHrefs = spineIdrefs.map(idref => {
    const href = manifest.get(idref);
    if (!href) throw new ParsingError('EpubParsingError', 'EPUB 章节缺少清单项');
    return href;
  });
  if (!spineHrefs.length) throw new ParsingError('EpubParsingError', 'EPUB 缺少章节');
  return { metadata, spineHrefs };
}

export function normalizeEpubPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

export function epubReference(href: string, opfPath = ''): string {
  const raw = href.trim().split(/[?#]/, 1)[0] ?? '';
  if (!raw) throw new ParsingError('EpubParsingError', 'EPUB 条目路径为空');
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); }
  catch { decoded = raw; }
  return normalizeEpubPath(decoded.startsWith('/') ? decoded : opfPath.slice(0, opfPath.lastIndexOf('/') + 1) + decoded);
}

// Compare resolved entries, so an OPF alias cannot bypass protection, and an
// obfuscated font does not make unrelated chapters unreadable.
export function epubDirectory<T extends { name: string }>(entries: readonly T[]) {
  const files = new Map<string, T>();
  const lowerFiles = new Map<string, T>();
  const encrypted = new Set<T>();
  for (const entry of entries) {
    const name = entry.name.replace(/\\/g, '/');
    if (name.endsWith('/')) continue;
    const normalized = normalizeEpubPath(name);
    files.set(name, entry);
    if (!files.has(normalized)) files.set(normalized, entry);
    const lower = normalized.toLowerCase();
    if (!lowerFiles.has(lower)) lowerFiles.set(lower, entry);
  }
  const find = (name: string) => files.get(name) ?? lowerFiles.get(name.toLowerCase());
  const required = (name: string): T => {
    const entry = find(name);
    if (!entry) throw new ParsingError('EpubParsingError', `EPUB 中未找到 ${name}: file not found`);
    if (encrypted.has(entry)) throw new ParsingError('EncryptedDocument', 'EPUB 正文受保护，无法读取');
    return entry;
  };
  const markEncrypted = (xml: string) => {
    let hasReferences = false;
    for (const token of xmlTokens(xml)) {
      if (token.kind !== 'start' || token.local !== 'CipherReference') continue;
      const entry = find(epubReference(token.attrs.URI ?? ''));
      if (entry) encrypted.add(entry);
      hasReferences = true;
    }
    if (!hasReferences) throw new ParsingError('EpubParsingError', 'EPUB 加密清单无效');
  };
  return { find, required, markEncrypted };
}

export function decodeEpubXml(content: Uint8Array, tolerateStrayBytes = false): string {
  const encoding = content[0] === 0xff && content[1] === 0xfe ? 'utf-16le'
    : content[0] === 0xfe && content[1] === 0xff ? 'utf-16be' : 'utf-8';
  try {
    return new TextDecoder(encoding, { fatal: !tolerateStrayBytes || encoding !== 'utf-8' }).decode(content);
  } catch {
    throw new ParsingError('EpubParsingError', 'EPUB 文本编码无效');
  }
}

export function epubChapterText(xml: string): string {
  if (!/<[a-zA-Z]/.test(xml) || !xml.includes('>') || /[^\t\n\r\u0020-\uFFFF]/.test(xml)) {
    throw new ParsingError('EpubParsingError', 'EPUB 章节内容损坏');
  }
  const text = rustTrim(htmlToText(xml));
  if (text && !/[^\s\uFFFD]/.test(text)) throw new ParsingError('EpubParsingError', 'EPUB 章节文本损坏');
  return text;
}

export function epubHeader(metadata: Map<string, string>): string {
  const title = metadata.get('title');
  const creator = metadata.get('creator');
  return [title ? `# ${title}` : '', creator ? `作者: ${creator}` : ''].filter(Boolean).join('\n\n');
}

export function epubPages(header: string, chapters: string[]): string[] {
  if (!chapters.length) throw new ParsingError('EpubParsingError', 'EPUB 没有可提取的正文');
  if (header) chapters.unshift(header);
  return chapters;
}

import {
  memoryZipSource, readAllBytes, ZipReader, type ZipByteSource, type ZipEntry,
} from '../../../../../../host/platform/zip/core/index.ts';
import { decodeBase64ToArrayBuffer } from '../previewUtils';
import { zipSync } from 'fflate';
import type { SlideByteSource } from './slideSource';
import { parseSlideXml, resolveSlideXmlPaths } from './slideReadXml';

const MIB = 1024 * 1024;
const MAX_PAGE_BYTES = 32 * MIB;
const MAX_XML_BYTES = 8 * MIB;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

// A Base64 triplet can straddle either edge of a requested ZIP range.
export function inlineSlideSource(normalized: string): ZipByteSource {
  const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0;
  const size = normalized.length / 4 * 3 - padding;
  return {
    size,
    async read(position, length) {
      if (!length || position >= size) return new Uint8Array();
      if (length > MAX_XML_BYTES) throw new Error('Slide range exceeds preview budget');
      const start = Math.floor(position / 3);
      const end = Math.ceil((position + length) / 3);
      const bytes = new Uint8Array(decodeBase64ToArrayBuffer(normalized.slice(start * 4, end * 4)));
      return bytes.subarray(position % 3, position % 3 + length);
    },
  };
}

function relatedPart(path: string, target: string) {
  const url = new URL(target, 'https://document.invalid/' + path);
  if (url.origin !== 'https://document.invalid') return null;
  const name = decodeURIComponent(url.pathname.slice(1));
  // A master refers to all its layouts. Include only the layout selected by the slide.
  if (name.startsWith('ppt/slideLayouts/') && !path.startsWith('ppt/slides/')) return null;
  return /^ppt\/(?:media|charts|diagrams|slideLayouts|slideMasters|theme)\//.test(name) ? name : null;
}

/** Build only the current slide's part graph. The renderer otherwise decodes every media entry on load. */
export async function openSlideArchive(input: ArrayBuffer | SlideByteSource, current: () => boolean) {
  const bytes: SlideByteSource = 'read' in input ? input : memoryZipSource(new Uint8Array(input));
  // The viewport runs one page at a time. Directory reads belong to the document,
  // then every header and payload read belongs to the active page.
  let pageSignal: AbortSignal | undefined;
  const zip = await ZipReader.open({
    size: bytes.size,
    read: (offset, length) => bytes.read(offset, length, pageSignal),
  }, { maxEntries: 16_384, maxCentralDirectoryBytes: MAX_XML_BYTES });
  if (!current()) return;
  const names = zip.entries.map(entry => entry.name);
  const shortDeck = names.filter(name => /^ppt\/slides\/slide\d+\.xml$/i.test(name)).length < 10;
  if (!('read' in input) && shortDeck && zip.entries.reduce((sum, item) => sum + item.size, 0) < MAX_PAGE_BYTES) return;
  const readPart = async (entry: ZipEntry, limit: number, visible: () => boolean) => {
    if (entry.size > limit || entry.compressedSize > MAX_PAGE_BYTES) throw new Error('Slide part exceeds preview budget');
    return readAllBytes(await zip.openEntry(entry, {
      onData() {
        if (!visible()) throw new Error('Slide no longer visible');
      },
    }));
  };
  const xml = async (name: string) => {
    const part = zip.find(name);
    return part ? decoder.decode(await readPart(part, MAX_XML_BYTES, current)) : null;
  };
  const presentation = await xml('ppt/presentation.xml');
  const rels = await xml('ppt/_rels/presentation.xml.rels');
  const paths = resolveSlideXmlPaths(names, presentation, rels);
  if (paths.length === 0) throw new Error('No slides in presentation');
  const types = await xml('[Content_Types].xml');
  const source = presentation ? parseSlideXml(presentation, 'presentation') : null;
  const list = source && Array.from(source.documentElement.children).find(node => node.localName === 'sldIdLst');
  const pages = list ? Array.from(list.children).filter(node => node.localName === 'sldId') : [];
  list?.replaceChildren();
  const typesDoc = types ? parseSlideXml(types, 'Types') : null;
  const overrides = new Map<string, Element>();
  if (typesDoc) {
    for (const node of Array.from(typesDoc.getElementsByTagNameNS('*', 'Override'))) {
      overrides.set((node.getAttribute('PartName') ?? '').slice(1), node);
      node.remove();
    }
  }
  const size = source?.getElementsByTagNameNS('*', 'sldSz')[0];
  const aspect = Number(size?.getAttribute('cy')) / Number(size?.getAttribute('cx'));
  return {
    count: paths.length,
    aspect: Number.isFinite(aspect) && aspect > 0 && aspect <= 10 ? aspect : 9 / 16,
    async page(index: number, visible: () => boolean, signal?: AbortSignal) {
      pageSignal = signal;
      const entries: Record<string, Uint8Array> = Object.create(null);
      let remaining = MAX_PAGE_BYTES;
      const store = (name: string, data: Uint8Array) => {
        if (data.length > remaining) throw new Error('Slide exceeds preview budget');
        remaining -= data.length;
        entries[name] = data;
      };
      const include = async (name: string) => {
        if (entries[name]) return entries[name];
        const part = zip.find(name);
        if (!part) return;
        const limit = /\.(xml|rels)$/i.test(name) ? Math.min(MAX_XML_BYTES, remaining) : remaining;
        const data = await readPart(part, limit, visible);
        store(name, data);
        return data;
      };
      const pending = new Set([paths[index]]);
      for (const path of pending) {
        if (!visible()) return;
        if (!await include(path)) {
          if (path === paths[index]) throw new Error('Missing slide XML');
          continue;
        }
        const links = await include(path.replace(/([^/]+)$/, '_rels/$1.rels'));
        if (!links) continue;
        const doc = parseSlideXml(decoder.decode(links), 'Relationships');
        for (const rel of Array.from(doc.getElementsByTagNameNS('*', 'Relationship'))) {
          if (rel.getAttribute('TargetMode') === 'External') continue;
          const target = relatedPart(path, rel.getAttribute('Target') ?? '');
          if (target && zip.has(target)) pending.add(target);
          if (pending.size > 512) throw new Error('Too many related slide parts');
        }
      }
      await include('ppt/tableStyles.xml');
      await include('docProps/app.xml');
      const serialize = (doc: Document) => encoder.encode(new XMLSerializer().serializeToString(doc));
      if (source && list && rels) {
        list.replaceChildren(pages[index]);
        store('ppt/presentation.xml', serialize(source));
        store('ppt/_rels/presentation.xml.rels', encoder.encode(rels));
      }
      if (typesDoc) {
        const doc = typesDoc.cloneNode(true) as Document;
        for (const path of Object.keys(entries)) {
          const override = overrides.get(path);
          if (override) doc.documentElement.appendChild(override.cloneNode(true));
        }
        store('[Content_Types].xml', serialize(doc));
      }
      if (!visible()) return;
      // Store without deflating: the page is consumed immediately and never written to disk.
      return zipSync(entries, { level: 0 }).buffer as ArrayBuffer;
    },
  };
}

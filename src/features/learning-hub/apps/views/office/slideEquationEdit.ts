import JSZip from 'jszip';
import { OFFICE_MATH } from '../officeMath';
import { decodeBase64ToArrayBuffer, normalizeBase64 } from '../previewUtils';
import { inspectOfficeZipContainer } from '../officeZipContainer';
import { parseSlideXml, readSlidePaths, selectAlternateContent } from './slideEquationEditXml';

export interface SlideEquationRun {
  id: string;
  kind: 'text' | 'math' | 'break';
  text: string;
  /** Index among this paragraph's <*:t> nodes, including fields. Breaks have no text node. */
  textIndex: number;
}

export interface SlideEquationParagraph {
  id: string;
  paragraphIndex: number;
  element: Element;
  runs: SlideEquationRun[];
}

export interface SlideEquationSlide {
  slideIndex: number;
  paragraphCount: number;
  paragraphs: SlideEquationParagraph[];
}

export interface SlideEquationDocument {
  slides: SlideEquationSlide[];
}

async function openSlides(base64: string) {
  const data = decodeBase64ToArrayBuffer(normalizeBase64(base64));
  const { issue, normalizedBuffer } = inspectOfficeZipContainer(data);
  if (issue) throw new Error('Invalid PowerPoint archive');
  const zip = await JSZip.loadAsync(normalizedBuffer);
  const paths = await readSlidePaths(zip);
  if (!paths.length || paths.some(path => !/^ppt\/slides\/[^/\\]+\.xml$/i.test(path) || !zip.file(path))) {
    throw new Error('Invalid PowerPoint slide list');
  }
  return { zip, paths };
}

const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const STRICT_DRAWING = 'http://purl.oclc.org/ooxml/drawingml/main';

function collectSlide(xml: string, path: string, slideIndex: number): SlideEquationSlide {
  const source = parseSlideXml(xml, 'sld');
  // Record the original offsets BEFORE selecting the visible compatibility
  // branch. The same string may occur in several runs, pages, or fallbacks.
  const ordinals = new Map(Array.from(source.getElementsByTagNameNS('*', 't'), (el, i) => [el, i] as const));
  selectAlternateContent(source);
  const elements = source.getElementsByTagNameNS('*', 'p');
  const paragraphs: SlideEquationParagraph[] = [];
  Array.from(elements).forEach((element, paragraphIndex) => {
    if (element.namespaceURI !== DRAWING && element.namespaceURI !== STRICT_DRAWING) return;
    const id = path + '#p' + paragraphIndex;
    const runs: SlideEquationRun[] = [];
    let index = 0;
    for (const node of Array.from(element.getElementsByTagName('*'))) {
      if (node.localName === 'br' && node.namespaceURI === element.namespaceURI) {
        runs.push({ id: id + ':br' + runs.length, kind: 'break', text: '\n', textIndex: -1 });
      }
      if (node.localName !== 't') continue;
      const textIndex = index++;
      const math = node.namespaceURI === OFFICE_MATH;
      // A field such as the auto-updated slide number is not ordinary text.
      if ((!math && node.namespaceURI !== element.namespaceURI) || node.parentElement?.localName !== 'r' ||
        node.parentElement.namespaceURI !== node.namespaceURI || node.childElementCount) continue;
      runs.push({
        id: path + '#t' + ordinals.get(node), kind: math ? 'math' : 'text',
        text: node.textContent ?? '', textIndex,
      });
    }
    if (runs.some(run => run.kind !== 'break')) paragraphs.push({ id, paragraphIndex, element, runs });
  });
  return { slideIndex, paragraphCount: elements.length, paragraphs };
}

export async function readSlideEquationDocument(base64Content: string): Promise<SlideEquationDocument> {
  const { zip, paths } = await openSlides(base64Content);
  const slides: SlideEquationSlide[] = [];
  for (const path of paths) {
    const xml = await zip.file(path)!.async('string');
    slides.push(collectSlide(xml, path, slides.length));
  }
  return { slides };
}

function escapeRun(value: string): string {
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) ||
      (code >= 0xd800 && code <= 0xdfff) || code === 0xfffe || code === 0xffff) {
      throw new Error('Invalid XML text');
    }
  }
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#13;');
}

// Only splice the text between the selected tags in the original, validated
// XML. Serializing the filtered DOM would discard the unselected branches.
// Skip comments, CDATA and processing instructions when locating text tags.
function replaceRuns(xml: string, path: string, changes: Map<string, string>) {
  const tags = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)((?:[^\s:<>/]+:)?t)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gu;
  let ordinal = 0;
  let cursor = 0;
  let result = '';
  let pending: string | undefined;
  for (const match of xml.matchAll(tags)) {
    const [tag, closing, name] = match;
    if (!name) continue;
    if (closing) {
      if (pending !== undefined) {
        result += pending;
        cursor = match.index!;
        pending = undefined;
      }
      continue;
    }
    const id = path + '#t' + ordinal++;
    if (!changes.has(id)) continue;
    const value = escapeRun(changes.get(id)!);
    changes.delete(id);
    const start = cursor;
    cursor = match.index! + tag.length;
    if (tag.endsWith('/>')) {
      result += xml.slice(start, cursor - 2) + '>' + value + '</' + name + '>';
    } else {
      result += xml.slice(start, cursor);
      pending = value;
    }
  }
  if (changes.size || pending !== undefined) throw new Error('Missing PowerPoint text run');
  return result + xml.slice(cursor);
}

export async function writeSlideEquationDocument(
  base64Content: string, edits: ReadonlyMap<string, string>,
): Promise<string> {
  if (!edits.size) return normalizeBase64(base64Content);
  const { zip, paths } = await openSlides(base64Content);
  const pending = new Map(edits);
  const targets = new Set(Array.from(edits.keys(), id => id.slice(0, id.lastIndexOf('#'))));
  let changed = false;
  for (const [slideIndex, path] of paths.entries()) {
    if (!targets.has(path)) continue;
    const entry = zip.file(path)!;
    const xml = await entry.async('string');
    const slide = collectSlide(xml, path, slideIndex);
    const changes = new Map<string, string>();
    for (const paragraph of slide.paragraphs) {
      for (const run of paragraph.runs) {
        if (run.kind === 'break' || !pending.has(run.id)) continue;
        const value = pending.get(run.id)!;
        if (value !== run.text) changes.set(run.id, value);
        pending.delete(run.id);
      }
    }
    if (!changes.size) continue;
    const edited = replaceRuns(xml, path, changes);
    parseSlideXml(edited, 'sld');
    zip.file(path, edited, { createFolders: false, date: entry.date });
    changed = true;
  }
  if (pending.size) throw new Error('Unknown or read-only PowerPoint text run');
  return changed
    ? zip.generateAsync({ type: 'base64', compression: 'DEFLATE' })
    : normalizeBase64(base64Content);
}

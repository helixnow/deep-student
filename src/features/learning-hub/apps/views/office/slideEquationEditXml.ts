import type JSZip from 'jszip';
import { OFFICE_MATH } from '../officeMath';

// OOXML parts never require an external DTD or custom entity definitions.
export function parseSlideXml(xml: string, root: string) {
  if (/<!DOCTYPE/i.test(xml)) throw new Error('Unexpected DTD in presentation XML');
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.documentElement.localName !== root || doc.getElementsByTagName('parsererror').length) {
    throw new Error('Invalid presentation XML');
  }
  return doc;
}

export function selectAlternateContent(source: Document) {
  for (const alternate of Array.from(source.getElementsByTagNameNS('*', 'AlternateContent'))) {
    const branches = Array.from(alternate.children);
    const branch = branches.find(item => item.getElementsByTagNameNS(OFFICE_MATH, 'oMath').length)
      ?? branches.find(item => item.localName === 'Fallback') ?? branches[0];
    if (branch) alternate.replaceWith(...Array.from(branch.children));
  }
}

export function resolveSlideXmlPaths(
  zipEntries: string[],
  presentationXml: string | null,
  relsXml: string | null,
): string[] {
  if (presentationXml && typeof DOMParser !== 'undefined') {
    const root = parseSlideXml(presentationXml, 'presentation').documentElement;
    // 仅主列表定义页序。PowerPoint 的分节扩展中另有一份不带 r:id 的 p14:sldIdLst。
    const slideList = Array.from(root.children).find((el) => el.localName === 'sldIdLst');
    if (!slideList) return [];
    if (!relsXml) throw new Error('Missing slide relationships XML');
    const relDoc = parseSlideXml(relsXml, 'Relationships');
    const relMap = new Map<string, string>();
    const relNodes = relDoc.getElementsByTagName('*');
    for (let i = 0; i < relNodes.length; i += 1) {
      const node = relNodes[i];
      if (node.localName !== 'Relationship' || node.getAttribute('TargetMode') === 'External') continue;
      const id = node.getAttribute('Id');
      const target = node.getAttribute('Target');
      if (id && target) {
        const normalized = target.replace(/^(?:\.\/|\/)+/, '');
        relMap.set(id, normalized.startsWith('ppt/') ? normalized : `ppt/${normalized}`);
      }
    }

    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const node of Array.from(slideList.children)) {
      if (node.localName !== 'sldId') continue;
      const rId =
        node.getAttribute('r:id') ??
        node.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
      const resolved = rId ? relMap.get(rId) : undefined;
      // 缺失页面不能直接跳过，否则之后所有引用和页码都会指错。
      if (!resolved || seen.has(resolved)) throw new Error('Invalid slide relationship XML');
      seen.add(resolved);
      ordered.push(resolved);
    }
    return ordered;
  }

  return zipEntries
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const numA = Number(/slide(\d+)\.xml$/i.exec(a)?.[1] ?? 0);
      const numB = Number(/slide(\d+)\.xml$/i.exec(b)?.[1] ?? 0);
      return numA - numB;
    });
}

export async function readSlidePaths(zip: JSZip): Promise<string[]> {
  const [presentation, rels] = await Promise.all([
    zip.file('ppt/presentation.xml')?.async('string'),
    zip.file('ppt/_rels/presentation.xml.rels')?.async('string'),
  ]);
  return resolveSlideXmlPaths(Object.keys(zip.files), presentation ?? null, rels ?? null);
}

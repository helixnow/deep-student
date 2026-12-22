import type JSZip from 'jszip';

type StreamingEntry = JSZip.JSZipObject & { internalStream(type: 'string'): JSZip.JSZipStreamHelper<string> };

// A styled worksheet can decompress to many times its archive size. Stop as soon as
// the necessary metadata has arrived, without building a DOM for all the cells.
function scan(entry: JSZip.JSZipObject, limit: number, visit: (chunk: string) => boolean) {
  const stream = (entry as StreamingEntry).internalStream('string');
  return new Promise<void>((resolve, reject) => {
    let size = 0;
    stream.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        stream.pause();
        reject(new Error('Worksheet metadata exceeds preview budget'));
      } else if (visit(chunk)) {
        stream.pause();
        resolve();
      }
    });
    stream.on('error', reject);
    stream.on('end', () => resolve());
    stream.resume();
  });
}

async function workbookXml(zip: JSZip, path: string) {
  const entry = zip.file(path);
  if (!entry) return null;
  let xml = '';
  await scan(entry, 2 * 1024 * 1024, chunk => { xml += chunk; return false; });
  return new DOMParser().parseFromString(xml, 'application/xml');
}

/**
 * Calc sizes its initial viewport from populated cells. Sheets containing only
 * merged ranges or formatting can report just 51 rows. Use the OOXML extent as
 * a lower bound for scrolling, leaving all painting and hit testing to Calc.
 */
export async function officeSheetHeight(base64: string, name: string, nativeHeight: number, signal: AbortSignal) {
  const { default: JSZip } = await import('jszip');
  if (signal.aborted) return 0;
  const archive = await JSZip.loadAsync(base64, { base64: true });
  const book = await workbookXml(archive, 'xl/workbook.xml');
  const sheet = Array.from(book?.getElementsByTagNameNS('*', 'sheet') ?? [])
    .find(node => node.getAttribute('name') === name);
  const id = sheet?.getAttribute('r:id');
  if (!id || signal.aborted) return 0;
  const rels = await workbookXml(archive, 'xl/_rels/workbook.xml.rels');
  const target = Array.from(rels?.getElementsByTagNameNS('*', 'Relationship') ?? [])
    .find(node => node.getAttribute('Id') === id && node.getAttribute('TargetMode') !== 'External')
    ?.getAttribute('Target');
  if (!target) return 0;
  const path = target.startsWith('/') ? target.slice(1) : 'xl/' + target;
  const entry = /^xl\/worksheets\/[^/]+\.xml$/i.test(path) && archive.file(path);
  if (!entry || signal.aborted) return 0;

  let rows = 0;
  let rowHeight = 0;
  let adjustment = 0;
  let tail = '';
  await scan(entry, 48 * 1024 * 1024, chunk => {
    if (signal.aborted) return true;
    const xml = tail + chunk;
    const end = xml.lastIndexOf('>') + 1;
    tail = xml.slice(Math.max(end, xml.lastIndexOf('<')));
    for (const [, tag, attrs] of xml.slice(0, end).matchAll(/<(?:\w+:)?(dimension|sheetFormatPr|sheetData|row)\b([^>]*)>/g)) {
      if (tag === 'dimension') {
        rows = Number(/\bref=["'][^"']*?[A-Z]+(\d+)["']/.exec(attrs)?.[1] ?? 0);
      } else if (tag === 'sheetFormatPr') {
        if (/\bzeroHeight=["'](?:1|true)["']/.test(attrs)) return true;
        rowHeight = Number(/\bdefaultRowHeight=["']([\d.]+)["']/.exec(attrs)?.[1] ?? 0) * 20;
      } else if (tag === 'sheetData') {
        if (rows * rowHeight <= nativeHeight) return true;
      } else if (/\bhidden=["'](?:1|true)["']/.test(attrs)) {
        adjustment -= rowHeight;
      } else {
        const custom = /\bht=["']([\d.]+)["']/.exec(attrs);
        if (custom) adjustment += Number(custom[1]) * 20 - rowHeight;
      }
    }
    return /<\/(?:\w+:)?sheetData\s*>/.test(xml);
  });
  const height = Math.round(rows * rowHeight + adjustment);
  return rows <= 1_048_576 && height > nativeHeight && height <= 0x7fff_ffff ? height : 0;
}

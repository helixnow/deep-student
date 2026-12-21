import { fnv1aHash32 } from './utils/fnv1a';

// Host caps a receipt at 500 entries. A staged request consumes every upload
// (including those beyond the receipt page), so bound it *before* staging.
export const RECEIPT_LIMIT = 500;

// Folder creation enforces 100 UTF-8 bytes, even for a valid local name.
// Keep both ends and a stable discriminator so retries find the same folder.
const encoder = new TextEncoder();
const segmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

export function folderTitle(name: string): string {
  if (encoder.encode(name).length <= 100) return name;
  const parts = segmenter ? Array.from(segmenter.segment(name), part => part.segment) : [...name];
  const edge = (chars: string[]) => {
    let bytes = 0;
    let count = 0;
    for (const char of chars) {
      bytes += encoder.encode(char).length;
      if (bytes > 44) break;
      count++;
    }
    return chars.slice(0, count);
  };
  const start = edge(parts).join('');
  const end = edge(parts.reverse()).reverse().join('');
  return `${start}…${fnv1aHash32(name).toString(16)}-${end}`;
}

export function stagedFolderPath(relativePath: string): string {
  const parts = relativePath.split('/');
  const fileName = parts.pop()!;
  return [...parts.map(folderTitle), fileName].join('/');
}

export function* stagedBatches<T extends { relativePath: string }>(files: readonly T[]) {
  let batch: T[] = [];
  let maxReceipts = 0;
  for (const entry of files) {
    // Each previously unseen parent can contribute one folder receipt.
    const cost = entry.relativePath.split('/').length;
    if (batch.length && maxReceipts + cost > RECEIPT_LIMIT) {
      yield batch;
      batch = [];
      maxReceipts = 0;
    }
    batch.push(entry);
    maxReceipts += cost;
  }
  if (batch.length) yield batch;
}

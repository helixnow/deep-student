import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { ARCHIVE_MANIFEST_MARKER, archiveManifestDisplayText, buildZipManifestFromBytes } from '../archiveManifest';
import { inspectOfficeZipContainer } from '../officeZipContainer';

const divider = '─'.repeat(32);
const manifest = (buffer: ArrayBuffer) => buildZipManifestFromBytes(buffer, 'notes.zip');

function pad(buffer: ArrayBuffer, length: number): ArrayBuffer {
  const bytes = new Uint8Array(buffer.byteLength + length);
  bytes.set(new Uint8Array(buffer));
  bytes.fill(0x0a, buffer.byteLength);
  return bytes.buffer;
}

async function zipWithUnicodePath(encodedStem: string) {
  const buffer = await new JSZip().file('中文.txt', 'one').generateAsync({
    type: 'arraybuffer',
    encodeFileName: name => name.replace('中文', encodedStem),
  });
  const view = new DataView(buffer);
  const central = view.getUint32(buffer.byteLength - 6, true);
  const extra = central + 46 + view.getUint16(central + 28, true);
  expect(view.getUint16(central + 8, true) & 0x0800).toBe(0);
  expect(view.getUint16(extra, true)).toBe(0x7075);
  return { buffer, central, extra };
}

describe('client ZIP manifest', () => {
  it.each([
    ['GBK', '\xd6\xd0\xce\xc4', 155],
    ['UTF-8', '\xe4\xb8\xad\xe6\x96\x87', 159],
  ] as const)('displays the Unicode Path for an unflagged %s filename', async (_, stem, length) => {
    const { buffer } = await zipWithUnicodePath(stem);
    expect(buffer.byteLength).toBe(length);
    expect(await manifest(buffer)).toBe(['notes.zip (1 files · 3 B)', divider, '中文.txt  (3 B)'].join('\n'));
  });

  it('uses Unicode paths for normalization, duplicate handling and sorting', async () => {
    const zip = new JSZip().file('z笔记.txt', 'one').file('a笔记.txt', 'two').file('dir/../a笔记.txt', 'x');
    const buffer = await zip.generateAsync({
      type: 'arraybuffer',
      encodeFileName: name => name.replace(/[az]笔记/, 'notes'),
    });
    expect(await manifest(buffer)).toBe([
      'notes.zip (2 files · 4 B)', divider, 'a笔记.txt  (1 B)', 'z笔记.txt  (3 B)',
    ].join('\n'));
  });

  it('keeps the original name for invalid Unicode Paths or an explicit UTF-8 flag', async () => {
    const { buffer, central, extra } = await zipWithUnicodePath('plain');
    for (const [reason, offset, value] of [
      ['unsupported version', extra + 4, 2],
      ['stale filename CRC', extra + 5, 0],
      ['invalid UTF-8', extra + 9, 0xff],
      ['empty name', extra + 2, 5],
      ['truncated field', extra + 2, 0xff],
      ['UTF-8 flag', central + 9, 8],
    ] as const) {
      const copy = buffer.slice(0);
      new DataView(copy).setUint8(offset, value);
      expect(await manifest(copy), reason).toContain('plain.txt  (3 B)');
    }
  });

  it('accepts an empty ZIP with an optional comment and padding only for archive previews', async () => {
    const empty = await new JSZip().generateAsync({ type: 'arraybuffer' });
    const commented = await new JSZip().generateAsync({ type: 'arraybuffer', comment: 'notes' });
    expect(empty.byteLength).toBe(22);
    for (const bytes of [empty, pad(commented, 64)]) {
      expect(await manifest(bytes)).toBe(`notes.zip (0 files · 0 B)\n${divider}`);
      expect(inspectOfficeZipContainer(bytes).issue).toBe('truncated');
    }
    expect(await manifest(commented.slice(0, -1))).toBeNull();
    expect(await manifest(pad(empty, 65))).toBeNull();
    new DataView(empty).setUint16(10, 1, true);
    expect(await manifest(empty)).toBeNull();
  });

  it('reads the ZIP64 end record when the classic fields contain sentinels', async () => {
    const bytes = new Uint8Array(56 + 20 + 22);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 0x06064b50, true);
    view.setBigUint64(4, 44n, true);
    view.setUint16(12, 45, true);
    view.setUint16(14, 45, true);
    view.setUint32(56, 0x07064b50, true);
    view.setUint32(72, 1, true);
    view.setUint32(76, 0x06054b50, true);
    bytes.fill(0xff, 84, 96);
    expect(await manifest(bytes.buffer)).toBe(`notes.zip (0 files · 0 B)\n${divider}`);
    view.setBigUint64(32, 1n, true);
    expect(await manifest(bytes.buffer)).toBeNull();
  });

  it('ignores a second end signature inside the ZIP comment', async () => {
    const comment = 'PK\x05\x06' + '\0'.repeat(18);
    const bytes = await new JSZip().file('a', 'x').generateAsync({ type: 'arraybuffer', comment });
    expect(await manifest(bytes)).toContain('a  (1 B)');
  });

  it('reports zero visible files for directories and metadata alone', async () => {
    const zip = new JSZip();
    zip.folder('notes');
    zip.file('__MACOSX/._index', 'metadata');
    expect(await manifest(await zip.generateAsync({ type: 'arraybuffer' })))
      .toBe(`notes.zip (0 files · 0 B)\n${divider}`);
  });

  it('filters directory flags even when a name lacks a trailing slash', async () => {
    const buffer = await new JSZip().file('folder', '').generateAsync({ type: 'arraybuffer', platform: 'UNIX' });
    const view = new DataView(buffer);
    const central = view.getUint32(buffer.byteLength - 6, true);
    for (const attributes of [0x10, 0x41ed0000]) {
      view.setUint32(central + 38, attributes, true);
      expect(await manifest(buffer)).toContain('(0 files · 0 B)');
    }
  });

  it('uses uncompressed directory sizes and normalized names without inflating file contents', async () => {
    const zip = new JSZip();
    zip.file('z.txt', 'z'.repeat(1024 * 1024));
    zip.file('a.txt', 'overwritten');
    zip.file('notes/../a.txt', 'abc');
    zip.file('b.txt', 'b'.repeat(1536));
    zip.file('__MACOSX/info', 'hidden');
    const buffer = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
    // A reserved DEFLATE block type would make extraction fail.
    new Uint8Array(buffer)[30 + 'z.txt'.length] = 0x07;
    expect(await manifest(pad(buffer, 1))).toBe([
      'notes.zip (3 files · 1.00 MB)', divider, 'a.txt  (3 B)', 'b.txt  (1.5 KB)', 'z.txt  (1.00 MB)',
    ].join('\n'));
  });

  it('sorts before limiting the list and includes hidden rows in the total', async () => {
    const zip = new JSZip();
    for (let i = 501; i >= 1; i--) zip.file(`${String(i).padStart(3, '0')}.txt`, 'x');
    const lines = (await manifest(await zip.generateAsync({ type: 'arraybuffer' })))!.split('\n');
    expect(lines).toHaveLength(503);
    expect(lines[0]).toBe('notes.zip (501 files · 501 B)');
    expect(lines[2]).toBe('001.txt  (1 B)');
    expect(lines[501]).toBe('500.txt  (1 B)');
    expect(lines[502]).toBe('... (+1 more)');
  });

  it('bounds each filename to one line without cutting a surrogate pair', async () => {
    const name = 'a\nb\rc\u2028d\u2029' + 'x'.repeat(502) + '📚' + 'y'.repeat(4096);
    const bytes = await new JSZip().file(name, 'one').generateAsync({ type: 'arraybuffer' });
    const text = await buildZipManifestFromBytes(bytes, 'notes\n.zip');
    expect(text).toBe(`notes .zip (1 files · 3 B)\n${divider}\na b c d ${'x'.repeat(502)}…  (3 B)`);
  });

  it('falls back on incomplete comments and malformed central directory records', async () => {
    const buffer = await new JSZip().file('a', 'x').generateAsync({ type: 'arraybuffer', comment: 'note' });
    expect(await manifest(buffer.slice(0, -1))).toBeNull();
    const view = new DataView(buffer);
    const central = view.getUint32(buffer.byteLength - 26 + 16, true);
    view.setUint16(central + 28, 0xffff, true);
    expect(await manifest(buffer)).toBeNull();
  });

  it('falls back for out-of-range offsets, encryption and unsupported compression', async () => {
    const buffer = await new JSZip().file('a', 'x').generateAsync({ type: 'arraybuffer' });
    const central = new DataView(buffer).getUint32(buffer.byteLength - 6, true);
    for (const [field, value] of [[42, buffer.byteLength], [8, 1], [10, 99]]) {
      const copy = buffer.slice(0);
      new DataView(copy).setUint16(central + field, value, true);
      expect(await manifest(copy)).toBeNull();
    }
  });

  it('bounds oversized saved manifests while preserving ordinary line endings', () => {
    const body = 'a\r\nb\r\n'.repeat(500);
    const text = archiveManifestDisplayText(`${ARCHIVE_MANIFEST_MARKER}\r\n${body}`);
    expect(text).toBe(body.slice(0, 502 * 3 + 1) + '…');
    const legacy = archiveManifestDisplayText('[压缩包清单]' + 'a'.repeat(600_000));
    expect(legacy).toHaveLength(500_000);
    expect(legacy.endsWith('…')).toBe(true);
  });
});

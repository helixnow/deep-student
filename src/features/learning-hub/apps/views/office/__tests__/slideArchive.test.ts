import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { inspectOfficeZipRanges } from '../../officeZipContainer';
import { inlineSlideSource, openSlideArchive } from '../slideArchive';

async function fixture() {
  const zip = new JSZip();
  for (let index = 1; index <= 10; index++) {
    zip.file('ppt/slides/slide' + index + '.xml', '<sld/>');
  }
  zip.file('ppt/slides/_rels/slide1.xml.rels', '<Relationships>' +
    '<Relationship Target="../media/image1.png"/><Relationship Target="../slideLayouts/slideLayout1.xml"/>' +
    '<Relationship Target="../media/image2.png" TargetMode="External"/></Relationships>');
  zip.file('ppt/slideLayouts/slideLayout1.xml', '<sldLayout/>');
  zip.file('ppt/slideLayouts/_rels/slideLayout1.xml.rels',
    '<Relationships><Relationship Target="../slideMasters/slideMaster1.xml"/></Relationships>');
  zip.file('ppt/slideMasters/slideMaster1.xml', '<sldMaster/>');
  zip.file('ppt/slideMasters/_rels/slideMaster1.xml.rels',
    '<Relationships><Relationship Target="../slideLayouts/slideLayout2.xml"/></Relationships>');
  zip.file('ppt/slideLayouts/slideLayout2.xml', '<sldLayout/>');
  zip.file('ppt/media/image1.png', 'first');
  zip.file('ppt/media/image2.png', 'second');
  return zip;
}

describe('presentation page parts', () => {
  it.each([63, 64, 65])('decodes unaligned Base64 slices through the final byte of %i bytes', async length => {
    const bytes = Buffer.from(Array.from({ length }, (_, i) => (i * 97) % 256));
    const source = inlineSlideSource(bytes.toString('base64'));
    expect(source.size).toBe(length);
    for (const start of [0, 7, 14, 21, length - 1]) {
      const data = await source.read(start, 41);
      expect(Buffer.from(data).equals(bytes.subarray(start, start + 41))).toBe(true);
    }
  });

  it('reads only ZIP metadata and related parts even when the inline source holds unused media', async () => {
    const zip = await fixture();
    zip.file('ppt/media/image2.png', new Uint8Array(2 * 1024 * 1024));
    const source = inlineSlideSource(await zip.generateAsync({ type: 'base64', compression: 'STORE' }));
    let bytesRead = 0;
    const archive = await openSlideArchive({
      size: source.size,
      async read(position, length) { bytesRead += length; return source.read(position, length); },
    }, () => true);
    const part = await archive!.page(0, () => true);
    expect(part).toBeTruthy();
    expect(bytesRead).toBeLessThan(100_000);
  });


  it('distinguishes compound documents, missing ZIP comment bytes and trailing padding with bounded reads', async () => {
    const size = 120 * 1024 * 1024;
    const seen: number[] = [];
    const compound = await inspectOfficeZipRanges({
      size,
      async read(_offset, length) {
        seen.push(length);
        return Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0);
      },
    });
    expect(compound.issue).toBe('encrypted-or-legacy');
    expect(seen).toEqual([4]);
    const zip = await fixture();
    zip.file('ppt/media/image2.png', new Uint8Array(128 * 1024));
    const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE', comment: 'end' });
    const inspect = (data: Buffer) => inspectOfficeZipRanges({
      size: data.length,
      async read(start, length) {
        seen.push(length);
        return data.subarray(start, start + length);
      },
    });
    expect((await inspect(bytes.subarray(0, -1))).issue).toBe('truncated');
    expect(await inspect(Buffer.concat([bytes, Buffer.from('\n')]))).toEqual({ issue: null, size: bytes.length });
    expect(Math.max(...seen)).toBeLessThan(66_000);
  });

  it('keeps only the requested page, embedded media and its layout and master', async () => {
    const zip = await fixture();
    const archive = await openSlideArchive(await zip.generateAsync({ type: 'arraybuffer' }), () => true);
    expect(archive?.count).toBe(10);
    const data = await archive!.page(0, () => true);
    const page = await JSZip.loadAsync(data!);
    expect(page.file('ppt/slides/slide1.xml')).toBeTruthy();
    expect(page.file('ppt/slides/slide2.xml')).toBeNull();
    expect(await page.file('ppt/media/image1.png')!.async('string')).toBe('first');
    expect(page.file('ppt/media/image2.png')).toBeNull();
    expect(page.file('ppt/slideMasters/slideMaster1.xml')).toBeTruthy();
    expect(page.file('ppt/slideLayouts/slideLayout2.xml')).toBeNull();
    expect(await archive!.page(1, () => false)).toBeUndefined();
  });

  it('limits inflated XML individually and can continue to the following page', async () => {
    const zip = await fixture();
    zip.file('ppt/slides/slide3.xml', ' '.repeat(8 * 1024 * 1024 + 1));
    const archive = await openSlideArchive(
      await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' }), () => true,
    );
    await expect(archive!.page(2, () => true)).rejects.toThrow('exceeds preview budget');
    expect(await archive!.page(3, () => true)).toBeDefined();
  });
});

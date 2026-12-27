import { expect, it } from 'vitest';
import { checkImageHeader, sniffImageDimensions } from '../image/header.ts';

function png(width: number, height: number) {
  const header = Buffer.from('89504e470d0a1a0a0000000d494844520000000000000000', 'hex');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

it('admits exact raster limits and rejects zero, excessive area and long thin images', () => {
  expect(() => checkImageHeader(png(8_000, 8_000), 'image/png')).not.toThrow();
  expect(() => checkImageHeader(png(65_535, 1), 'image/png')).not.toThrow();
  for (const bytes of [png(0, 1), png(8_000, 8_001), png(65_536, 1), png(1, 0xffff_ffff)]) {
    expect(() => checkImageHeader(bytes, 'image/png')).toThrow(/pixel budget/);
  }
});

it('checks signatures even when a name or declared type would allow the format', () => {
  const jpeg = Buffer.from('ffd8ffe000040000ffc2000b080002000301011100', 'hex');
  expect(() => checkImageHeader(jpeg, ' IMAGE/JPG ')).not.toThrow();
  expect(sniffImageDimensions(jpeg)).toEqual({ width: 3, height: 2 });
  expect(() => checkImageHeader(jpeg, 'image/png')).toThrow(/signature/);
  expect(() => checkImageHeader(Buffer.from('%PDF-1.4'), 'image/png')).toThrow(/signature/);
  expect(() => checkImageHeader(jpeg.subarray(0, -1), 'image/jpeg')).toThrow(/header/);
  expect(() => checkImageHeader(png(1, 1).subarray(0, 23))).toThrow(/header/);
});

it('checks GIF, top-down BMP and all three WebP headers without a pixel decoder', () => {
  const gif = Buffer.from('GIF89a\x03\x00\x02\x00', 'latin1');
  const bmp = Buffer.from('424d0000000000000000000000002800000003000000feffffff', 'hex');
  const webp = (type: string, hex: string) => Buffer.concat([
    Buffer.from('RIFF0000WEBP' + type + '0000'), Buffer.from(hex, 'hex'),
  ]);
  for (const bytes of [gif, bmp, webp('VP8 ', '0000009d012a03000200'),
    webp('VP8L', '2f02400000'), webp('VP8X', '00000000020000010000')]) {
    expect(sniffImageDimensions(bytes)).toEqual({ width: 3, height: 2 });
    expect(() => checkImageHeader(bytes)).not.toThrow();
  }
  expect(() => checkImageHeader(webp('VP8X', '00000000ffffffffffff'))).toThrow(/pixel budget/);
});

it('checks the SVG root and viewport without treating vector documents as raster inputs', () => {
  const svg = Buffer.from('<?xml version="1.0"?>\n<!-- image --><svg viewBox="0 0 120 60"></svg>');
  expect(() => checkImageHeader(svg, 'image/svg+xml')).not.toThrow();
  expect(() => checkImageHeader(svg)).toThrow(/signature/);
  expect(() => checkImageHeader(Buffer.from('<html><svg/>'), 'image/svg+xml')).toThrow(/signature/);
  expect(() => checkImageHeader(Buffer.from('<svg width="20e3" height="20000px"/>'), 'image/svg+xml'))
    .toThrow(/pixel budget/);
});

it('checks the primary HEIF extent as well as its smaller thumbnail', () => {
  function box(type: string, ...parts: Buffer[]) {
    const value = Buffer.concat([Buffer.from('0000' + type), ...parts]);
    value.writeUInt32BE(value.length);
    return value;
  }
  const extent = (size: number) => {
    const data = Buffer.alloc(12);
    data.writeUInt32BE(size, 4);
    data.writeUInt32BE(size, 8);
    return box('ispe', data);
  };
  const heif = (size: number) => Buffer.concat([
    box('ftyp', Buffer.from('heic0000')),
    box('meta', Buffer.alloc(4), box('iprp', box('ipco', extent(64), extent(size)))),
  ]);
  expect(() => checkImageHeader(heif(2048), 'image/heic')).not.toThrow();
  expect(() => checkImageHeader(heif(20_000), 'image/heif')).toThrow(/pixel budget/);
  expect(() => checkImageHeader(heif(2048).subarray(0, 16), 'image/heic')).toThrow(/dimensions/);
  expect(() => checkImageHeader(png(2, 2), 'image/heic')).toThrow(/signature/);
});

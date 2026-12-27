/**
 * Magic-byte sniffing. `null` means "not a known image format" and the caller
 * must drop the bytes instead of sending them as an image.
 */
export function sniffImageMime(bytes: Uint8Array): string | null {
  const startsWith = (prefix: readonly number[]): boolean =>
    bytes.length >= prefix.length && prefix.every((byte, index) => bytes[index] === byte);
  if (startsWith([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith([0x47, 0x49, 0x46, 0x38, 0x37, 0x61])) return 'image/gif'; // GIF87a
  if (startsWith([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return 'image/gif'; // GIF89a
  if (bytes.length >= 12 && startsWith([0x52, 0x49, 0x46, 0x46])
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp';
  }
  if (startsWith([0x42, 0x4d])) return 'image/bmp';
  return null;
}

type Dimensions = { width: number; height: number };

/** Inspect only the signature and metadata. Native dimensions() can decode pixels. */
export function sniffImageDimensions(bytes: Uint8Array): Dimensions | null {
  const len = bytes.byteLength;
  if (len < 10) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);
  const mime = sniffImageMime(bytes);
  if (mime === 'image/png' && len >= 24 && view.getUint32(12) === 0x4948_4452) {
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (mime === 'image/gif') {
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }
  if (mime === 'image/bmp' && len >= 26) {
    const dibSize = view.getUint32(14, true);
    if (dibSize === 12) {
      return { width: view.getUint16(18, true), height: view.getUint16(20, true) };
    }
    if (dibSize >= 40) {
      return { width: view.getInt32(18, true), height: Math.abs(view.getInt32(22, true)) };
    }
  }
  if (mime === 'image/webp' && len >= 25) {
    const chunk = view.getUint32(12, false);
    // 'VP8 '
    if (len >= 30 && chunk === 0x5650_3820 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      return {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
      };
    }
    // 'VP8L'
    if (chunk === 0x5650_384c && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1,
      };
    }
    // 'VP8X'
    if (len >= 30 && chunk === 0x5650_3858) {
      const widthMinusOne = bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16);
      const heightMinusOne = bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16);
      return { width: widthMinusOne + 1, height: heightMinusOne + 1 };
    }
  }

  // JPEG: FF D8 ... SOF markers
  if (mime === 'image/jpeg') {
    let offset = 2;
    while (offset + 4 <= len) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < len && bytes[offset] === 0xff) offset += 1;
      if (offset >= len) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (marker === 0xd9 || marker === 0xda) break;
      if (offset + 2 > len) break;
      const segLen = view.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > len) break;
      const isSof = (
        (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf)
      );
      if (isSof && segLen >= 7) {
        return {
          height: view.getUint16(offset + 3, false),
          width: view.getUint16(offset + 5, false),
        };
      }
      offset += segLen;
    }
  }

  return null;
}

export const maxImageBytes = 50 * 1024 * 1024;
const maxImageDimension = 65_535;
const maxImagePixels = 64_000_000;

function checkDimensions({ width, height }: Dimensions): void {
  if (!(width > 0 && height > 0 && width <= maxImageDimension && height <= maxImageDimension
    && width * height <= maxImagePixels)) {
    throw new Error(`Image dimensions (${width}x${height}) exceed pixel budget`);
  }
}

// HEIF can describe a small thumbnail before the primary grid. Validate every
// spatial extent in the property container, skipping encoded media boxes.
function checkHeif(bytes: Uint8Array): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const type = (i: number) => String.fromCharCode(...bytes.subarray(i + 4, i + 8));
  if (bytes.length < 16 || type(0) !== 'ftyp' || view.getUint32(0) < 16
    || !['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(type(4))) {
    throw new Error('Invalid HEIF signature');
  }
  let found = false;
  function visit(start: number, end: number, depth: number): void {
    for (let i = start; i + 8 <= end;) {
      const size = view.getUint32(i);
      if (size < 8 || size > end - i) throw new Error('Invalid HEIF box');
      if (depth === 3 && type(i) === 'ispe') {
        if (size < 20) throw new Error('Truncated HEIF dimensions');
        checkDimensions({ width: view.getUint32(i + 12), height: view.getUint32(i + 16) });
        found = true;
      } else if (type(i) === ['meta', 'iprp', 'ipco'][depth]) {
        visit(i + (depth === 0 ? 12 : 8), i + size, depth + 1);
      }
      i += size;
    }
  }
  visit(0, bytes.length, 0);
  if (!found) throw new Error('Missing HEIF dimensions');
}

// SVGs are stored as vector documents. Only inspect the opening element,
// without resolving entities or handing the document to a raster decoder.
function checkSvg(bytes: Uint8Array): void {
  let prefix = new TextDecoder().decode(bytes.subarray(0, 16_384)).trimStart();
  while (prefix.startsWith('<!--') || prefix.startsWith('<?xml') || prefix.startsWith('<!DOCTYPE svg')) {
    const marker = prefix.startsWith('<!--') ? '-->' : '>';
    const end = prefix.indexOf(marker);
    if (end < 0) throw new Error('Invalid SVG preamble');
    prefix = prefix.slice(end + marker.length).trimStart();
  }
  const tag = /^<svg(?=[\s/>])[^>]*>/.exec(prefix)?.[0];
  if (!tag) throw new Error('Invalid SVG signature');
  const width = /\swidth\s*=\s*["']([^"']+)/.exec(tag)?.[1];
  const height = /\sheight\s*=\s*["']([^"']+)/.exec(tag)?.[1];
  const box = /\sviewBox\s*=\s*["']([^"']+)/.exec(tag)?.[1]?.trim().split(/[\s,]+/).map(Number);
  if (box) checkDimensions({ width: box[2]!, height: box[3]! });
  if (width || height) checkDimensions({
    width: Math.ceil(parseFloat(width ?? '300')), height: Math.ceil(parseFloat(height ?? '150')),
  });
}

/** With no declared MIME, accept only raster formats supported by compression. */
export function checkImageHeader(bytes: Uint8Array, declaredMime?: string): void {
  if (bytes.length > maxImageBytes) throw new Error(`Image exceeds ${maxImageBytes} bytes`);
  const mime = declaredMime?.split(';', 1)[0]?.trim().toLowerCase();
  if (mime === 'image/svg+xml') return checkSvg(bytes);
  if (mime === 'image/heic' || mime === 'image/heif') return checkHeif(bytes);
  const actual = sniffImageMime(bytes);
  if (!actual || (mime !== undefined && (mime === 'image/jpg' ? 'image/jpeg' : mime) !== actual)) {
    throw new Error('Image signature does not match MIME type');
  }
  const size = sniffImageDimensions(bytes);
  if (!size) throw new Error('Invalid or incomplete image header');
  checkDimensions(size);
}

import type { NativeImage } from './api.ts';

const MAX_CHAT_IMAGE_BYTES = 1_200_000;
const MAX_CHAT_IMAGE_EDGE = 2048;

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

export async function prepareChatImage(bytes: Uint8Array, image?: NativeImage):
  Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  const mimeType = sniffImageMime(bytes);
  if (mimeType === null) return null;
  const passthrough = bytes.length <= MAX_CHAT_IMAGE_BYTES && mimeType !== 'image/bmp' ? { bytes, mimeType } : null;
  if (image === undefined) return passthrough;
  const dimensions = await image.dimensions(bytes).catch(() => null);
  if (passthrough && (dimensions === null || Math.max(dimensions.width, dimensions.height) <= MAX_CHAT_IMAGE_EDGE)) {
    return passthrough;
  }

  try {
    const decoded = await image.decodeRgba(bytes);
    const { width, height } = decoded;
    let output = decoded;
    if (Math.max(width, height) > MAX_CHAT_IMAGE_EDGE) {
      const size = image.resizeDimensions(width, height, MAX_CHAT_IMAGE_EDGE, MAX_CHAT_IMAGE_EDGE);
      output = image.resizeRgba(decoded, size.width, size.height, 'triangle');
    }
    try {
      bytes = await image.encodeJpegWithinLimit(output, MAX_CHAT_IMAGE_BYTES, [86, 75, 60, 45]);
    } catch {
      const edge = Math.min(1024, Math.max(output.width, output.height));
      const size = image.resizeDimensions(output.width, output.height, edge, edge);
      output = image.resizeRgba(output, size.width, size.height, 'triangle');
      bytes = await image.encodeJpegWithinLimit(output, MAX_CHAT_IMAGE_BYTES, [75, 60, 45]);
    }
    return { bytes, mimeType: 'image/jpeg' };
  } catch {
    return passthrough;
  }
}

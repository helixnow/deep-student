import { sniffImageMime } from './header.ts';
export { sniffImageMime };
import type { NativeImage } from './api.ts';

const MAX_CHAT_IMAGE_BYTES = 1_200_000;
const MAX_CHAT_IMAGE_EDGE = 2048;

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

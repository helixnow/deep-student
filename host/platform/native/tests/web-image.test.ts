import { expect, it, vi } from 'vitest';
import { webImage } from '../image/web.ts';

it('drops alpha before the canvas can blend JPEG pixels with black, but preserves it for PNG', async () => {
  // Node has no OffscreenCanvas. Capture the pixels before browser premultiplication.
  const frames: number[][] = [];
  vi.stubGlobal('ImageData', class {
    constructor(readonly data: Uint8ClampedArray) {}
  });
  vi.stubGlobal('OffscreenCanvas', class {
    getContext() {
      return { canvas: this, putImageData(image: ImageData) { frames.push([...image.data]); } };
    }
    async convertToBlob({ type }: { type: string }) { return new Blob([], { type }); }
  });
  try {
    const bytes = Uint8Array.of(9, 10, 20, 30, 0, 40, 50, 60, 128, 70, 80, 90, 255, 8);
    const original = bytes.slice();
    const input = { width: 3, height: 1, rgba: bytes.subarray(1, 13) };
    await webImage.encode(input, { format: 'jpeg', quality: 90 });
    await webImage.encode(input, { format: 'png' });
    expect(frames).toEqual([
      [10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255],
      [...original.subarray(1, 13)],
    ]);
    expect(bytes).toEqual(original);
  } finally {
    vi.unstubAllGlobals();
  }
});

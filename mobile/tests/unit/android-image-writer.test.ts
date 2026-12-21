import { Buffer } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openAndroidImageWriter } from '../../src/shell/android-native.ts';

const native = vi.hoisted(() => ({
  beginImageExport: vi.fn<() => Promise<{ id: string }>>(),
  writeDocumentChunk: vi.fn<(args: { id: string; data: string }) => Promise<void>>(),
  createDocument: vi.fn<() => Promise<{ id: string } | { cancelled: true }>>(),
  publishImageExport: vi.fn<() => Promise<void>>(),
  abortImageExport: vi.fn<() => Promise<void>>(),
  closeDocument: vi.fn<(args: { id: string; discard?: boolean }) => Promise<void>>(),
}));

vi.mock('@capacitor/core', () => ({ Capacitor: {}, registerPlugin: () => native }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const block = 256 * 1024;
const staged = { id: 'staged' };
const target = { id: 'output' };

describe('Android image export', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    native.beginImageExport.mockResolvedValue(staged);
    native.createDocument.mockResolvedValue(target);
    native.writeDocumentChunk.mockResolvedValue(undefined);
    native.publishImageExport.mockResolvedValue(undefined);
    native.abortImageExport.mockResolvedValue(undefined);
    native.closeDocument.mockResolvedValue(undefined);
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it('awaits each native block, preserves subviews and publishes exactly once with the byte count', async () => {
    const writer = await openAndroidImageWriter('复习.zip', 'application/zip');
    const bytes = new Uint8Array(2 * block + 12).map((_, i) => i % 251).subarray(4, -1);
    let pending = 0;
    native.writeDocumentChunk.mockImplementation(async () => {
      pending++;
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(pending).toBe(1);
      pending--;
    });
    await writer.write(new Uint8Array());
    await writer.write(bytes);
    await writer.write(Uint8Array.of(0, 255));
    const sent = native.writeDocumentChunk.mock.calls.map(([{ id, data }]) => {
      expect(id).toBe(staged.id);
      return Buffer.from(data, 'base64');
    });
    expect(sent.map(data => data.length)).toEqual([block, block, 7, 2]);
    expect(Buffer.concat(sent).equals(Buffer.concat([bytes, Uint8Array.of(0, 255)]))).toBe(true);
    expect(native.createDocument).not.toHaveBeenCalled();
    await expect(writer.close()).resolves.toEqual({ saved: true });
    expect(native.createDocument).toHaveBeenCalledWith({ fileName: '复习.zip', mimeType: 'application/zip' });
    expect(native.publishImageExport).toHaveBeenCalledWith({ id: staged.id, targetId: target.id, size: bytes.length + 2 });
    await writer.abort();
    await expect(writer.write(bytes)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(writer.close()).rejects.toMatchObject({ name: 'AbortError' });
    expect(native.createDocument).toHaveBeenCalledTimes(1);
    expect(native.publishImageExport).toHaveBeenCalledTimes(1);
    expect(native.abortImageExport).not.toHaveBeenCalled();
  });

  it('encodes the original bytes without a data URL prefix on older WebViews', async () => {
    class LegacyBytes extends Uint8Array {}
    Object.defineProperty(LegacyBytes.prototype, 'toBase64', { value: undefined });
    const read = vi.fn();
    vi.stubGlobal('FileReader', class {
      result = '';
      onload?: () => void;
      async readAsDataURL(blob: Blob) {
        read(blob.size);
        this.result = 'data:application/octet-stream;base64,' + Buffer.from(await blob.arrayBuffer()).toString('base64');
        this.onload?.();
      }
    });
    const writer = await openAndroidImageWriter('图.png', 'image/png');
    await writer.write(new LegacyBytes([1, 0, 255, 2]).subarray(1, 3));
    await writer.close();
    expect(read).toHaveBeenCalledWith(2);
    expect(native.writeDocumentChunk).toHaveBeenCalledWith({ id: staged.id, data: 'AP8=' });
  });

  it('rejects path components before staging and never shows a picker for an empty file', async () => {
    await expect(openAndroidImageWriter('../bad.png', 'image/png')).rejects.toThrow('Invalid image export');
    expect(native.beginImageExport).not.toHaveBeenCalled();
    const writer = await openAndroidImageWriter('empty.png', 'image/png');
    await writer.write(new Uint8Array());
    await expect(writer.close()).rejects.toThrow('Invalid image export state');
    await writer.abort();
    expect(native.writeDocumentChunk).not.toHaveBeenCalled();
    expect(native.createDocument).not.toHaveBeenCalled();
    expect(native.abortImageExport).toHaveBeenCalledWith(staged);
  });

  it('stops between blocks when cancellation happens during a native write', async () => {
    let cancelled = false;
    const writer = await openAndroidImageWriter('map.png', 'image/png', () => cancelled);
    native.writeDocumentChunk.mockImplementationOnce(async () => { cancelled = true; });
    await expect(writer.write(new Uint8Array(block + 1))).rejects.toMatchObject({ name: 'AbortError' });
    await writer.abort();
    await writer.abort();
    expect(native.writeDocumentChunk).toHaveBeenCalledTimes(1);
    expect(native.abortImageExport).toHaveBeenCalledTimes(1);
    expect(native.createDocument).not.toHaveBeenCalled();
  });

  it('discards the staged file when the system picker is dismissed', async () => {
    const writer = await openAndroidImageWriter('map.png', 'image/png');
    await writer.write(Uint8Array.of(1));
    native.createDocument.mockResolvedValueOnce({ cancelled: true });
    await expect(writer.close()).resolves.toEqual({ saved: false });
    await writer.abort();
    expect(native.abortImageExport).toHaveBeenCalledTimes(1);
    expect(native.publishImageExport).not.toHaveBeenCalled();
    expect(native.closeDocument).not.toHaveBeenCalled();
  });

  it('closes a selected target without publishing if the export was cancelled inside the picker', async () => {
    let cancelled = false;
    const writer = await openAndroidImageWriter('map.png', 'image/png', () => cancelled);
    await writer.write(Uint8Array.of(1));
    native.createDocument.mockImplementationOnce(async () => {
      cancelled = true;
      return target;
    });
    await expect(writer.close()).resolves.toEqual({ saved: false });
    // The picker has already created a native handle. Cancelled exports must release its SAF link too.
    expect(native.closeDocument).toHaveBeenCalledWith({ id: target.id, discard: true });
    expect(native.abortImageExport).toHaveBeenCalledWith(staged);
    expect(native.publishImageExport).not.toHaveBeenCalled();
  });

  it.each(['write', 'picker', 'publish'])('propagates a %s error and allows the caller to abort', async phase => {
    const writer = await openAndroidImageWriter('map.png', 'image/png');
    const error = new Error('native ' + phase + ' failure');
    if (phase === 'write') {
      native.writeDocumentChunk.mockRejectedValueOnce(error);
      await expect(writer.write(new Uint8Array(block + 1))).rejects.toBe(error);
      expect(native.writeDocumentChunk).toHaveBeenCalledTimes(1);
      expect(native.createDocument).not.toHaveBeenCalled();
    } else {
      await writer.write(Uint8Array.of(1));
      if (phase === 'picker') native.createDocument.mockRejectedValueOnce(error);
      else native.publishImageExport.mockRejectedValueOnce(error);
      await expect(writer.close()).rejects.toBe(error);
    }
    await writer.abort();
    expect(native.abortImageExport).toHaveBeenCalledWith(staged);
    await expect(writer.close()).rejects.toMatchObject({ name: 'AbortError' });
    expect(native.publishImageExport).toHaveBeenCalledTimes(phase === 'publish' ? 1 : 0);
  });
});

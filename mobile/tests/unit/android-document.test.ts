import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAndroidInvokeHandler, saveAndroidDocument } from '../../src/shell/android-native.ts';
import { inferMimeType } from '../../src/shell/opfs.ts';

const native = vi.hoisted(() => ({
  createDocument: vi.fn(),
  writeDocumentChunk: vi.fn(),
  closeDocument: vi.fn(),
}));

vi.mock('@capacitor/core', () => ({ registerPlugin: () => native, Capacitor: {} }));

describe('Android document saves', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    native.createDocument.mockResolvedValue({ id: 'out', path: 'android-saf:out' });
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it.each([
    ['txt', 'text/plain'], ['md', 'text/markdown'], ['csv', 'text/csv'], ['html', 'text/html'],
  ])('passes the bare type for a .%s resource without changing its bytes', async (ext, expected) => {
    const fileName = '课程.' + ext;
    const file = new Blob(['原文']);
    const mimeType = inferMimeType(fileName);
    await expect(saveAndroidDocument(file, fileName, mimeType)).resolves.toEqual({
      method: 'android-saf', path: 'android-saf:out',
    });
    expect(native.createDocument).toHaveBeenCalledWith({ fileName, mimeType: expected });
    expect(native.writeDocumentChunk).toHaveBeenCalledWith({ id: 'out', data: '5Y6f5paH' });
    expect(native.closeDocument).toHaveBeenCalledExactlyOnceWith({ id: 'out' });
  });

  it('strips parameters from the binary command and stops when the picker is dismissed', async () => {
    native.createDocument.mockResolvedValueOnce({ cancelled: true });
    const handler = createAndroidInvokeHandler(() => undefined);
    await expect(handler({
      type: 'invoke', cmd: 'mobile_save_document', callback: 1, error: 2,
      headers: { 'x-file-name': 'notes.txt', 'x-file-mime': 'Text/Plain ; charset="utf-8"' },
      payload: { contentType: 'application/octet-stream', data: new Uint8Array([1]) },
    })).resolves.toBeNull();
    expect(native.createDocument).toHaveBeenCalledWith({ fileName: 'notes.txt', mimeType: 'text/plain' });
    expect(native.writeDocumentChunk).not.toHaveBeenCalled();
    expect(native.closeDocument).not.toHaveBeenCalled();
  });

  it.each(['write', 'close'])('discards the failed %s link, preserves the error and allows another save', async phase => {
    const file = new Blob([new Uint8Array(256 * 1024 + 1)]);
    const save = () => saveAndroidDocument(file, 'notes.pdf', 'application/pdf');
    const failure = new Error(phase + ' refused');
    if (phase === 'write') native.writeDocumentChunk.mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);
    else native.closeDocument.mockRejectedValueOnce(failure);
    const cleanupError = new Error('cleanup failed');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    native.closeDocument.mockRejectedValueOnce(cleanupError);
    await expect(save()).rejects.toBe(failure);
    expect(native.closeDocument).toHaveBeenLastCalledWith({ id: 'out', discard: true });
    expect(warning).toHaveBeenCalledWith(expect.any(String), cleanupError);

    native.createDocument.mockResolvedValueOnce({ id: 'retry', path: 'android-saf:retry' });
    await expect(save()).resolves.toEqual({ method: 'android-saf', path: 'android-saf:retry' });
    expect(native.closeDocument).toHaveBeenLastCalledWith({ id: 'retry' });
  });
});

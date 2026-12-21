import { afterEach, describe, expect, it, vi } from 'vitest';
import { openPngFileSink } from '../pngFileSink';

const fs = vi.hoisted(() => ({
  BaseDirectory: { Temp: 12 },
  writeFile: vi.fn(),
  lstat: vi.fn(),
  rename: vi.fn(),
}));
const pickSavePath = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/plugin-fs', () => fs);
vi.mock('@/utils/fileManager', () => ({ fileManager: { pickSavePath } }));

const options = {
  title: '导出分片',
  defaultFileName: '课程复习.zip',
  filters: [{ name: 'ZIP', extensions: ['zip'] }],
  mimeType: 'application/zip' as const,
};

function desktop() {
  vi.stubGlobal('__DS_PLATFORM__', { kind: 'desktop', os: 'darwin' });
  vi.stubGlobal('__DS_WEBUI__', false);
}

function web(active: boolean) {
  vi.stubGlobal('__DS_WEBUI__', true);
  vi.stubGlobal('navigator', { userActivation: { isActive: active } });
  const picker = vi.fn();
  vi.stubGlobal('showSaveFilePicker', picker);
  return picker;
}

describe('PNG and ZIP file sink', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it('sends binary chunks to one exclusive temporary file and only publishes after confirmation', async () => {
    desktop();
    const sink = (await openPngFileSink(options))!;
    const a = new Uint8Array([9, 10, 11]).subarray(1);
    await sink.write(a);
    await sink.write(new Uint8Array([12]));
    const [staged] = fs.writeFile.mock.calls[0];
    expect(staged).toMatch(/^mindmap-[\da-f-]+\.part$/i);
    expect(fs.writeFile.mock.calls).toEqual([
      [staged, a, { baseDir: 12, createNew: true, mode: 0o600 }],
      [staged, new Uint8Array([12]), { baseDir: 12, append: true, create: false }],
    ]);
    expect(pickSavePath).not.toHaveBeenCalled();
    fs.lstat.mockResolvedValue({ isFile: true, size: 3 });
    pickSavePath.mockResolvedValue('/chosen/renamed.zip');
    expect(await sink.close()).toEqual({ saved: true });
    expect(fs.rename).toHaveBeenCalledWith(staged, '/chosen/renamed.zip', { oldPathBaseDir: 12 });
    await expect(sink.close()).rejects.toMatchObject({ name: 'AbortError' });
    expect(pickSavePath).toHaveBeenCalledTimes(1);
  });

  it('does not open a save dialog or touch a destination after cancellation', async () => {
    desktop();
    const sink = (await openPngFileSink(options))!;
    await sink.write(new Uint8Array([7]));
    await sink.abort();
    await expect(sink.write(new Uint8Array([8]))).rejects.toMatchObject({ name: 'AbortError' });
    await expect(sink.close()).rejects.toMatchObject({ name: 'AbortError' });
    expect(pickSavePath).not.toHaveBeenCalled();
    expect(fs.rename).not.toHaveBeenCalled();
  });

  it('rejects a short write before the dialog appears', async () => {
    desktop();
    const sink = (await openPngFileSink(options))!;
    await sink.write(new Uint8Array([7, 8]));
    fs.lstat.mockResolvedValue({ isFile: true, size: 1 });
    await expect(sink.close()).rejects.toThrow('Incomplete image export');
    expect(pickSavePath).not.toHaveBeenCalled();
    expect(fs.rename).not.toHaveBeenCalled();
  });

  it('never replaces a destination if the dialog or an in-flight save is cancelled', async () => {
    desktop();
    fs.lstat.mockResolvedValue({ isFile: true, size: 1 });
    for (const path of [null, '/chosen/exists.zip']) {
      const sink = (await openPngFileSink(options))!;
      await sink.write(new Uint8Array([7]));
      pickSavePath.mockImplementationOnce(async () => {
        if (path) await sink.abort();
        return path;
      });
      await expect(sink.close()).rejects.toMatchObject({ name: 'AbortError' });
      expect(fs.rename).not.toHaveBeenCalled();
    }
  });

  it('reports a non-atomic cross-device move without rewriting the destination', async () => {
    desktop();
    const sink = (await openPngFileSink(options))!;
    await sink.write(new Uint8Array([7]));
    fs.lstat.mockResolvedValue({ isFile: true, size: 1 });
    pickSavePath.mockResolvedValue('/another-volume/chosen.zip');
    fs.rename.mockRejectedValue(new Error('Cross-device link'));
    await expect(sink.close()).rejects.toThrow('Cross-device link');
    expect(fs.writeFile).toHaveBeenCalledTimes(1);
  });

  it('uses the browser swap file and forwards abort without closing it', async () => {
    const picker = web(true);
    const writer = { write: vi.fn(), abort: vi.fn(), close: vi.fn() };
    picker.mockResolvedValue({ createWritable: async () => writer });
    const sink = (await openPngFileSink(options))!;
    const bytes = new Uint8Array([3, 5]);
    await sink.write(bytes);
    await sink.abort();
    expect(picker).toHaveBeenCalledWith({
      suggestedName: '课程复习.zip',
      types: [{ description: '导出分片', accept: { 'application/zip': ['.zip'] } }],
    });
    expect(writer.write).toHaveBeenCalledWith(bytes);
    expect(writer.abort).toHaveBeenCalledOnce();
    expect(writer.close).not.toHaveBeenCalled();
    expect(fs.writeFile).not.toHaveBeenCalled();
  });

  it('propagates browser cancellation instead of triggering a second download', async () => {
    const picker = web(true);
    picker.mockRejectedValue(new DOMException('cancel', 'AbortError'));
    await expect(openPngFileSink(options)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it.each([
    { fileName: '课程复习.zip', mimeType: 'application/zip' as const, fromBlob: false },
    { fileName: '导图.png', mimeType: 'image/png' as const, fromBlob: true },
  ])('forwards $fileName and cancellation to the Android writer', async ({ fileName, mimeType, fromBlob }) => {
    const picker = web(true);
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
    const writer = { write: vi.fn(), abort: vi.fn(), close: vi.fn() };
    const factory = vi.fn().mockResolvedValue(writer);
    vi.stubGlobal('__DS_ANDROID_IMAGE_WRITER__', factory);
    const isCancelled = () => false;
    const sink = await openPngFileSink({ ...options, defaultFileName: fileName, mimeType, isCancelled }, fromBlob);
    expect(sink).toBe(writer);
    expect(factory).toHaveBeenCalledWith(fileName, mimeType, isCancelled);
    expect(picker).not.toHaveBeenCalled();
    expect(fs.writeFile).not.toHaveBeenCalled();
  });

  it('packs Android PNG headers and bands in order and waits for the last write before publication', async () => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
    const writer = { write: vi.fn(), abort: vi.fn(), close: vi.fn().mockResolvedValue({ saved: true }) };
    vi.stubGlobal('__DS_ANDROID_IMAGE_WRITER__', vi.fn().mockResolvedValue(writer));
    const sink = await openPngFileSink({ ...options, defaultFileName: 'test.png', mimeType: 'image/png' });
    await sink!.write(new Uint8Array(8).fill(1));
    await sink!.write(new Uint8Array(25).fill(2));
    expect(writer.write).not.toHaveBeenCalled();
    await sink!.write(new Uint8Array(256 * 1024).fill(3));
    expect(writer.write).toHaveBeenCalledOnce();
    const first = writer.write.mock.calls[0][0] as Uint8Array;
    expect(first.byteLength).toBe(256 * 1024);
    expect([first[0], first[7], first[8], first[32], first[33], first.at(-1)]).toEqual([1, 1, 2, 2, 3, 3]);
    await expect(sink!.close()).resolves.toEqual({ saved: true });
    expect(writer.write).toHaveBeenLastCalledWith(new Uint8Array(33).fill(3));
    expect(writer.write.mock.invocationCallOrder[1]).toBeLessThan(writer.close.mock.invocationCallOrder[0]);
  });

  it('does not flush a cancelled Android PNG or publish on final write failure', async () => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
    const writer = { write: vi.fn().mockRejectedValue(new Error('full')), abort: vi.fn(), close: vi.fn() };
    vi.stubGlobal('__DS_ANDROID_IMAGE_WRITER__', vi.fn().mockResolvedValue(writer));
    const open = () => openPngFileSink({ ...options, defaultFileName: 'test.png', mimeType: 'image/png' });
    const cancelled = await open();
    await cancelled!.write(Uint8Array.of(1));
    await cancelled!.abort();
    await expect(cancelled!.close()).rejects.toMatchObject({ name: 'AbortError' });
    expect(writer.write).not.toHaveBeenCalled();
    const failed = await open();
    await failed!.write(Uint8Array.of(2));
    await expect(failed!.close()).rejects.toThrow('full');
    await failed!.abort();
    expect(writer.abort).toHaveBeenCalledTimes(2);
    expect(writer.close).not.toHaveBeenCalled();
  });

  it('propagates an Android staging failure instead of opening another picker', async () => {
    const picker = web(true);
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
    const failure = new Error('staging unavailable');
    vi.stubGlobal('__DS_ANDROID_IMAGE_WRITER__', vi.fn().mockRejectedValue(failure));
    await expect(openPngFileSink(options)).rejects.toBe(failure);
    expect(picker).not.toHaveBeenCalled();
  });

  it('keeps the Android bridge isolated and skips other stream pickers for ready-made blobs', async () => {
    const picker = web(true);
    const factory = vi.fn();
    vi.stubGlobal('__DS_ANDROID_IMAGE_WRITER__', factory);
    expect(await openPngFileSink(options, true)).toBeUndefined();
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'ios' });
    expect(await openPngFileSink(options)).toBeUndefined();
    desktop();
    expect(await openPngFileSink(options, true)).toBeUndefined();
    expect(factory).not.toHaveBeenCalled();
    expect(picker).not.toHaveBeenCalled();
  });

  it('falls back to fileManager on mobile or when a browser picker is unavailable', async () => {
    const picker = web(false);
    expect(await openPngFileSink(options)).toBeUndefined();
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
    vi.stubGlobal('navigator', { userActivation: { isActive: true } });
    expect(await openPngFileSink(options)).toBeUndefined();
    expect(picker).not.toHaveBeenCalled();
    vi.stubGlobal('__DS_PLATFORM__', undefined);
    vi.stubGlobal('showSaveFilePicker', undefined);
    expect(await openPngFileSink(options)).toBeUndefined();
  });
});

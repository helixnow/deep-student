import { afterEach, expect, it, vi } from 'vitest';
import { getMobileMediaBlob } from '../mobileMediaBlob';

const path = '/deep-student/slots/slotA/vfs_blobs/ab/abc.bin';

function installStorage(os: string, type = 'application/octet-stream') {
  vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os });
  const file = new File(['recording'], 'abc.bin', { type });
  const slice = vi.spyOn(file, 'slice');
  const getFile = vi.fn(async () => file);
  const getFileHandle = vi.fn(async () => ({ getFile }));
  const dir = { getDirectoryHandle: vi.fn(), getFileHandle };
  dir.getDirectoryHandle.mockResolvedValue(dir);
  const getDirectory = vi.fn(async () => dir);
  vi.stubGlobal('navigator', { storage: { getDirectory } });
  return { file, slice, getDirectory, dir, getFile };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('opens an existing mobile snapshot without creating entries and types .bin blobs for playback', async () => {
  const { file, slice, getFile, dir } = installStorage('android');
  const blob = await getMobileMediaBlob(path, 'video/mp4; codecs="avc1"');
  expect(dir.getDirectoryHandle.mock.calls).toEqual([['deep-student'], ['slots'], ['slotA'], ['vfs_blobs'], ['ab']]);
  expect(dir.getFileHandle.mock.calls).toEqual([['abc.bin']]);
  expect(getFile).toHaveBeenCalledOnce();
  expect(slice).toHaveBeenCalledWith(0, file.size, 'video/mp4');
  expect(blob).toMatchObject({ type: 'video/mp4', size: file.size });
});

it('passes an already typed audio File through and propagates missing snapshot failures', async () => {
  const { file, slice, getFile } = installStorage('ios', 'audio/mpeg');
  await expect(getMobileMediaBlob(path, 'audio/mpeg')).resolves.toBe(file);
  expect(slice).not.toHaveBeenCalled();
  getFile.mockRejectedValueOnce(new DOMException('missing', 'NotFoundError'));
  await expect(getMobileMediaBlob(path, 'audio/mpeg')).rejects.toMatchObject({ name: 'NotFoundError' });
});

it('leaves desktop, WebUI and ordinary browsers on the existing media path', async () => {
  const { getDirectory } = installStorage('android');
  vi.stubGlobal('__DS_WEBUI__', true);
  await expect(getMobileMediaBlob(path, 'video/mp4')).resolves.toBeNull();
  vi.stubGlobal('__DS_WEBUI__', false);
  vi.stubGlobal('__DS_PLATFORM__', { kind: 'desktop', os: 'darwin' });
  await expect(getMobileMediaBlob(path, 'video/mp4')).resolves.toBeNull();
  vi.stubGlobal('__DS_PLATFORM__', undefined);
  await expect(getMobileMediaBlob(path, 'video/mp4')).resolves.toBeNull();
  expect(getDirectory).not.toHaveBeenCalled();
});

it('rejects paths outside the mobile blob store and non-media types before touching OPFS', async () => {
  const { getDirectory } = installStorage('android');
  for (const invalid of [
    '/deep-student/tmp/movie.mp4', path.replace('slotA', 'archive'), path.replace('ab/', '../'),
    path.replace('ab/', '..\\'), path.replace('ab/', './'), path + '/', 'file://' + path,
  ]) {
    await expect(getMobileMediaBlob(invalid, 'video/mp4')).rejects.toThrow();
  }
  await expect(getMobileMediaBlob(path, 'text/html')).rejects.toThrow();
  expect(getDirectory).not.toHaveBeenCalled();
});

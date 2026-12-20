import { afterEach, describe, expect, it, vi } from 'vitest';
import { fs, writeAllBytes, type LocalFileHandle } from '../src/local-fs.ts';
import { renameOver } from '../src/fsutil.ts';

afterEach(() => { vi.restoreAllMocks(); });

describe('download integrity', () => {
  it.each([null, 4])('retries only the unwritten bytes at position %s', async position => {
    const input = Buffer.from('数学课件');
    const accepted: Buffer[] = [];
    const positions: (number | null)[] = [];
    const write: LocalFileHandle['write'] = async (data, offset = 0, length = data.length, at = null) => {
      const bytesWritten = Math.min(5, length);
      positions.push(at);
      accepted.push(Buffer.from(data.subarray(offset, offset + bytesWritten)));
      return { bytesWritten };
    };
    await writeAllBytes({ write }, input, position);
    expect(Buffer.concat(accepted)).toEqual(input);
    expect(positions).toEqual(position === null ? [null, null, null] : [4, 9, 14]);
  });

  it.each([0, -1, 4, Number.NaN])('rejects a write count of %s for a three-byte chunk', async bytesWritten => {
    const write = vi.fn(async () => ({ bytesWritten }));
    await expect(writeAllBytes({ write }, new Uint8Array(3))).rejects.toThrow();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('never copies onto a valid backup after an atomic replace failure', async () => {
    vi.spyOn(fs, 'rename').mockRejectedValue(new Error('destination is locked'));
    const copy = vi.spyOn(fs, 'copyFile').mockResolvedValue(undefined);
    const unlink = vi.spyOn(fs, 'unlink').mockResolvedValue(undefined);
    await expect(renameOver('backup.tmp', 'backup.zip')).rejects.toThrow('保存下载文件失败');
    expect(copy).not.toHaveBeenCalled();
    expect(unlink).not.toHaveBeenCalledWith('backup.zip');
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { confirm } from '@tauri-apps/plugin-dialog';
import { vfsFileApi } from '../vfsFileApi';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ confirm: vi.fn() }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));

describe('file update confirmation', () => {
  const params = { fileId: 'file_one', base64Content: 'YWJj', syncOriginalPath: false };
  const token = 'b'.repeat(64);
  const challenge = 'VFS_SHARED_UPDATE_REQUIRED:' + token;
  beforeEach(() => { vi.resetAllMocks(); });

  it('retries a shared edit once, with exactly the confirmed payload', async () => {
    vi.mocked(invoke).mockRejectedValueOnce(challenge).mockResolvedValueOnce({ sha256: 'saved' });
    vi.mocked(confirm).mockResolvedValueOnce(true);
    await expect(vfsFileApi.updateContent(params)).resolves.toEqual({ sha256: 'saved' });
    expect(confirm).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith('vfs_update_file_content', {
      params: { ...params, sharedUpdateConfirmation: token },
    });
  });
  it('cancels without a second call when the user declines', async () => {
    vi.mocked(invoke).mockRejectedValueOnce(challenge);
    vi.mocked(confirm).mockResolvedValueOnce(false);
    await expect(vfsFileApi.updateContent(params)).rejects.toMatchObject({ name: 'AbortError' });
    expect(invoke).toHaveBeenCalledOnce();
  });
  it('never automatically accepts a changed scope or concurrent version', async () => {
    vi.mocked(invoke).mockRejectedValueOnce(challenge).mockRejectedValueOnce('CONFLICT');
    vi.mocked(confirm).mockResolvedValueOnce(true);
    await expect(vfsFileApi.updateContent(params)).rejects.toBe('CONFLICT');
    expect(confirm).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledTimes(2);
  });
});

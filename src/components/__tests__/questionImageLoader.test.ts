import { describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { loadQuestionImageUrls, QUESTION_IMAGE_LOAD_ERROR } from '../questionImageLoader';

describe('loadQuestionImageUrls', () => {
  it('每张图都有结果：成功给 data URL，未找到或调用被拒绝记为失败哨兵（#465）', async () => {
    const fetchContent = vi.fn(async (id: string) => {
      if (id === 'file_ok') return { content: 'QUJD', found: true };
      if (id === 'file_missing') return { content: null, found: false };
      throw new Error(`Invalid attachment ID format: ${id}`);
    });

    const urls = await loadQuestionImageUrls(
      [
        { id: 'file_ok', mime: 'image/jpeg' },
        { id: 'file_missing', mime: 'image/png' },
        { id: 'bad_id', mime: 'image/png' },
      ],
      fetchContent,
    );

    expect(urls).toEqual({
      file_ok: 'data:image/jpeg;base64,QUJD',
      file_missing: QUESTION_IMAGE_LOAD_ERROR,
      bad_id: QUESTION_IMAGE_LOAD_ERROR,
    });
  });

  it('默认经 vfs_get_attachment_content 取图', async () => {
    const { invoke } = await import('@tauri-apps/api/core');
    vi.mocked(invoke).mockResolvedValueOnce({ content: 'eA==', found: true });

    const urls = await loadQuestionImageUrls([{ id: 'res_fig', mime: 'image/png' }]);

    expect(invoke).toHaveBeenCalledWith('vfs_get_attachment_content', { attachmentId: 'res_fig', maxBytes: 50 * 1024 * 1024 });
    expect(urls.res_fig).toBe('data:image/png;base64,eA==');
  });
});

it('recovers an unversioned local image using its own verified attachment hash', async () => {
  const { invoke } = await import('@tauri-apps/api/core');
  const hash = 'a'.repeat(64);
  const ipc = vi.mocked(invoke).mockReset()
    .mockResolvedValueOnce({ found: false })
    .mockResolvedValueOnce({ id: 'att_old', contentHash: hash })
    .mockResolvedValueOnce({ found: true, content: 'eA==' });

  expect(await loadQuestionImageUrls([{ id: 'att_old', mime: 'image/png', hash: '' }]))
    .toEqual({ att_old: 'data:image/png;base64,eA==' });
  expect(ipc.mock.calls).toEqual([
    ['vfs_get_attachment_content', { attachmentId: 'att_old', maxBytes: 50 * 1024 * 1024 }],
    ['vfs_get_attachment', { attachmentId: 'att_old' }],
    ['vfs_get_attachment_content', { attachmentId: 'att_old', expectedImageHash: hash }],
  ]);
});

it('never substitutes the current attachment for a missing version or a different attachment', async () => {
  const { invoke } = await import('@tauri-apps/api/core');
  const hash = 'b'.repeat(64);
  const ipc = vi.mocked(invoke).mockReset()
    .mockResolvedValueOnce({ found: false })
    .mockResolvedValueOnce({ found: false })
    .mockResolvedValueOnce({ id: 'att_other', contentHash: hash });
  const image = { id: 'att_old', mime: 'image/png' };
  expect((await loadQuestionImageUrls([{ ...image, hash }])).att_old).toBe(QUESTION_IMAGE_LOAD_ERROR);
  expect(ipc).toHaveBeenCalledTimes(1);
  expect((await loadQuestionImageUrls([image])).att_old).toBe(QUESTION_IMAGE_LOAD_ERROR);
  expect(ipc).toHaveBeenCalledTimes(3);
});

it('does not resolve a cropped figure by a reusable local id alone', async () => {
  const { invoke } = await import('@tauri-apps/api/core');
  const ipc = vi.mocked(invoke).mockReset();
  expect(await loadQuestionImageUrls([{ id: 'img_1', mime: 'image/png' }]))
    .toEqual({ img_1: QUESTION_IMAGE_LOAD_ERROR });
  expect(ipc).not.toHaveBeenCalled();
});

import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { getContentAgentSurface } from '@/features/workbench/apps/content/contentAgentSurfaces';
import { ImageViewerWrapper as Viewer } from '../ImageViewerWrapper';
import { ImagePreviewContext } from '../imagePreviewContext';

const Preview = React.lazy(() => import('@/features/learning-hub/apps/views/StandaloneImagePreview'));
function ImageViewerWrapper(props: React.ComponentProps<typeof Viewer>) {
  return <ImagePreviewContext.Provider value={Preview}><Viewer {...props} /></ImagePreviewContext.Provider>;
}

const { get, getContent, notify } = vi.hoisted(() => ({
  get: vi.fn(), getContent: vi.fn(), notify: vi.fn(),
}));
vi.mock('@/dstu/api', () => ({ dstu: { get, getContent } }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(),
  invoke: vi.fn(),
}));

function success(id: string) {
  return { ok: true, value: { id, name: `${id}.png`, path: `/${id}`, type: 'image' } };
}

describe('DSTU image editor', () => {
  beforeEach(() => {
    vi.stubGlobal('URL', Object.assign(class extends URL {}, {
      createObjectURL: vi.fn(() => 'blob:picture'), revokeObjectURL: vi.fn(),
    }));
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === 'vfs_get_attachment') return { size: 128 };
      if (command === 'vfs_get_file_blob_path') return null;
      if (command === 'vfs_get_attachment_content') return { found: true, content: 'AQ==' };
      throw new Error(command);
    });
    get.mockImplementation(async (path: string) => success(path.slice(1)));
    getContent.mockResolvedValue({ ok: true, value: '<image_ocr id="file_photo">text</image_ocr>' });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it('opens the original picture, independent of OCR text and workbench actions, and keeps close available', async () => {
    const onClose = vi.fn();
    render(<ImageViewerWrapper path="/file_photo" onClose={onClose} />);
    expect(await screen.findByRole('img', { name: 'file_photo.png' }, { timeout: 5000 }))
      .toHaveAttribute('src', 'blob:picture');
    expect(getContent).not.toHaveBeenCalled();
    expect(getContentAgentSurface('image', 'file_photo')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /关闭|close/ }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each([success('att_first'), { ok: false, error: { toUserMessage: () => 'old error' } }])(
    'drops a late metadata result after a path switch (%j)', async (result) => {
      const first = Promise.withResolvers<unknown>();
      get.mockReturnValueOnce(first.promise);
      const { rerender } = render(<ImageViewerWrapper path="/att_first" />);
      rerender(<ImageViewerWrapper path="/att_second" />);
      await screen.findByRole('img', { name: 'att_second.png' });
      await act(async () => first.resolve(result));
      expect(screen.getByRole('img')).toHaveAttribute('alt', 'att_second.png');
      expect(notify).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalledWith('vfs_get_attachment', { attachmentId: 'att_first' });
    },
  );

  it('leaves the dialog closable when a host has no preview provider', () => {
    const onClose = vi.fn();
    render(<Viewer path="/file_photo" onClose={onClose} />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(get).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /关闭|close/ }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('offers a retry when a missing node was returned as a successful read', async () => {
    get.mockResolvedValueOnce({ ok: true, value: null });
    render(<ImageViewerWrapper path="/att_retry" />);
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: /重试|retry/ }));
    await screen.findByRole('img', { name: 'att_retry.png' });
  });

  it('shows an empty path immediately and retries rejected metadata reads', async () => {
    get.mockRejectedValueOnce(new Error('read failed'));
    const { rerender } = render(<ImageViewerWrapper path="" />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(get).not.toHaveBeenCalled();
    rerender(<ImageViewerWrapper path="/att_retry" />);
    await screen.findByText('read failed');
    fireEvent.click(screen.getByRole('button', { name: /重试|retry/ }));
    await screen.findByRole('img', { name: 'att_retry.png' });
    expect(get.mock.calls).toEqual([['/att_retry'], ['/att_retry']]);
  });
});

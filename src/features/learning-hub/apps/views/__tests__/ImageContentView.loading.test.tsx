import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { DstuNode } from '@/dstu';
import { getContentAgentSurface } from '@/features/workbench/apps/content/contentAgentSurfaces';
import ImageContentView from '../ImageContentView';

vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(),
  invoke: vi.fn(),
}));

function makeImage(id: string, name: string): DstuNode {
  return { id, sourceId: id, name, path: `/${id}`, type: 'file', createdAt: 0, updatedAt: 0 };
}

function mockImageUrls() {
  let counter = 0;
  const createObjectURL = vi.fn(() => `blob:image-${++counter}`);
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  return { createObjectURL, revokeObjectURL };
}

function loadImage(img: HTMLElement) {
  Object.defineProperties(img, { naturalWidth: { value: 800 }, naturalHeight: { value: 600 } });
  fireEvent.load(img);
}

function mockFileRead() {
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === 'vfs_get_attachment') return { size: 128 };
    if (command === 'vfs_get_file_blob_path') return '/picture.png';
    return Uint8Array.of(1).buffer;
  });
}

describe('ImageContentView loading generation', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it.each(['img_problem', 'res_alias', 'att_merged'])(
    'previews %s through the bounded content lookup without an attachment row or disk path',
    async (id) => {
      mockImageUrls();
      vi.mocked(invoke).mockImplementation(async (command) => {
        if (command === 'vfs_get_attachment' && !id.startsWith('att_')) throw new Error('Invalid attachment ID format');
        if (command === 'vfs_get_attachment_content') return { found: true, content: 'AQ==' };
        return null;
      });
      render(<ImageContentView node={makeImage(id, 'exercise.png')} />);
      await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
      expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:image-1');
      expect(invoke).toHaveBeenCalledWith('vfs_get_attachment_content', {
        attachmentId: id, maxBytes: 20 * 1024 * 1024 - 1,
      });
    },
  );

  it('checks size again after a failed lookup before reading a large image on retry', async () => {
    mockImageUrls();
    vi.mocked(invoke).mockRejectedValueOnce(new Error('database busy')).mockImplementation(async (command) => {
      if (command === 'vfs_get_attachment') return { size: 20 * 1024 * 1024 };
      if (command === 'vfs_get_file_blob_path') return '/large.png';
      if (command === 'read_file_bytes') return Uint8Array.of(1).buffer;
      throw new Error(command);
    });
    render(<ImageContentView node={makeImage('file_large', 'large.png')} />);
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    expect(screen.getByRole('note')).toHaveTextContent('20.0 MB');
    expect(invoke).not.toHaveBeenCalledWith('read_file_bytes', expect.anything());
    fireEvent.click(screen.getByRole('button', { name: /继续加载|loadAnyway/ }));
    expect(await screen.findByRole('img')).toHaveAttribute('src', 'blob:image-1');
  });

  it.each(['res_large', 'img_large'])('keeps oversized content-only reference %s behind confirmation', async (id) => {
    mockImageUrls();
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'vfs_get_attachment_content') {
        if (args?.maxBytes) {
          if (id === 'img_large') throw new Error('attachment content exceeds preview limit: 31457280 > 20971519 bytes');
          return { found: false, error: 'Attachment file too large: 31457280 bytes exceeds 20971519 bytes' };
        }
        return { found: true, content: 'AQ==' };
      }
      return null;
    });
    render(<ImageContentView node={makeImage(id, 'large.png')} />);
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    expect(screen.getByRole('note')).toHaveTextContent('30.0 MB');
    expect(invoke).not.toHaveBeenCalledWith('vfs_get_file_content', expect.anything());
    fireEvent.click(screen.getByRole('button', { name: /继续加载|loadAnyway/ }));
    expect(await screen.findByRole('img')).toHaveAttribute('src', 'blob:image-1');
  });

  it('does not bypass a rejected size limit via an unbounded file fallback when metadata is stale', async () => {
    mockImageUrls();
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === 'vfs_get_attachment') return { size: 128 };
      if (command === 'vfs_get_file_blob_path') return '/large.png';
      if (command === 'read_file_bytes') {
        throw new Error('文件过大: 31457280 字节，超过读取上限 20971519 字节: /large.png');
      }
      if (command === 'vfs_get_attachment_content') return { found: false };
      return { found: true, content: 'AQ==' };
    });
    render(<ImageContentView node={makeImage('file_stale', 'large.png')} />);
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    expect(invoke).not.toHaveBeenCalledWith('vfs_get_file_content', expect.anything());
    expect(screen.getByRole('note')).toHaveTextContent('30.0 MB');
  });

  it('reports ready only after decode, drops failed URLs, and recovers on retry', async () => {
    const { revokeObjectURL } = mockImageUrls();
    const node = makeImage('file_picture', 'picture.png');
    mockFileRead();
    const { unmount } = render(<ImageContentView node={node} />);
    const image = await screen.findByRole('img');
    const surface = getContentAgentSurface('image', node.id)!;
    expect(surface.getSummary().ready).toBe(false);
    fireEvent.error(image);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:image-1');
    expect(surface.getSummary().ready).toBe(false);
    expect(surface.rotate?.(90)).toMatchObject({ handled: false });
    fireEvent.click(screen.getByRole('button', { name: /重试|retry/ }));
    loadImage(await screen.findByRole('img'));
    expect(surface.getSummary()).toMatchObject({ ready: true, naturalWidth: 800 });
    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:image-2');
    expect(revokeObjectURL).toHaveBeenCalledTimes(2);
    expect(getContentAgentSurface('image', node.id)).toBeNull();
  });

  it('refreshes changed bytes for the same ID without inheriting the previous zoom or rotation', async () => {
    const { revokeObjectURL } = mockImageUrls();
    const node = makeImage('file_picture', 'picture.png');
    mockFileRead();
    const { rerender } = render(<ImageContentView node={{ ...node, resourceHash: 'first' }} />);
    loadImage(await screen.findByRole('img'));
    const surface = getContentAgentSurface('image', node.id)!;
    act(() => { surface.setZoom?.(150); surface.rotate?.(90); });
    expect(surface.getSummary()).toMatchObject({ rotation: 90, zoomPercent: 150, fitMode: false });
    expect(screen.getByRole('img').parentElement).toHaveStyle({ width: '900px', height: '1200px' });
    rerender(<ImageContentView node={{ ...node, resourceHash: 'second' }} />);
    expect(await screen.findByRole('img')).toHaveAttribute('src', 'blob:image-2');
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:image-1');
    expect(getContentAgentSurface('image', node.id)?.getSummary()).toMatchObject({
      rotation: 0, fitMode: true, ready: false, naturalWidth: null,
    });
  });

  it('returns to Fit on a second double click even when actual pixels are less than 1% larger', async () => {
    mockImageUrls();
    mockFileRead();
    vi.stubGlobal('ResizeObserver', class {
      constructor(private resize: (entries: ResizeObserverEntry[]) => void) {}
      observe(el: Element) {
        Object.defineProperties(el, {
          clientWidth: { value: 825, configurable: true }, clientHeight: { value: 700, configurable: true },
        });
        this.resize([]);
      }
      disconnect() {}
      unobserve() {}
    });
    const node = makeImage('file_near_fit', 'picture.png');
    render(<ImageContentView node={node} />);
    loadImage(await screen.findByRole('img'));
    const surface = getContentAgentSurface('image', node.id)!;
    expect(surface.getSummary()).toMatchObject({ zoomPercent: 99, fitMode: true });
    fireEvent.doubleClick(screen.getByRole('img'));
    expect(surface.getSummary()).toMatchObject({ zoomPercent: 100, fitMode: false });
    fireEvent.doubleClick(screen.getByRole('img'));
    expect(surface.getSummary()).toMatchObject({ zoomPercent: 99, fitMode: true });
  });

  it('accumulates wheel deltas before a redraw and leaves Ctrl+R alone', async () => {
    mockImageUrls();
    mockFileRead();
    const node = makeImage('file_wheel', 'picture.png');
    render(<ImageContentView node={node} />);
    loadImage(await screen.findByRole('img'));
    const image = screen.getByRole('img');
    const surface = getContentAgentSurface('image', node.id)!;
    act(() => {
      fireEvent.wheel(image, { deltaY: -100, ctrlKey: true });
      fireEvent.wheel(image, { deltaY: -100, ctrlKey: true });
    });
    expect(surface.getSummary().zoomPercent).toBe(Math.round(100 * Math.exp(0.4)));
    fireEvent.keyDown(image, { key: 'r', ctrlKey: true });
    expect(surface.getRotation?.()).toBe(0);
    fireEvent.keyDown(image, { key: 'r' });
    expect(surface.getRotation?.()).toBe(90);
    fireEvent.keyDown(image, { key: 'Escape' });
    expect(surface.getSummary()).toMatchObject({ rotation: 0, fitMode: true });
  });

  it.each(['rejects', 'resolves'] as const)(
    'keeps the new preview when the old file fallback %s after a switch',
    async (outcome) => {
      const oldImage = makeImage('att_previous', 'previous.png');
      const newImage = makeImage('file_current', 'current.png');
      const createObjectURL = vi.fn(() => 'blob:current');
      const revokeObjectURL = vi.fn();
      vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));

      const { promise: oldFallback, resolve, reject } = Promise.withResolvers<{ found: boolean; content: string }>();
      vi.mocked(invoke).mockImplementation(async (command, args) => {
        switch (command) {
          case 'vfs_get_attachment':
            return { size: 128 };
          case 'vfs_get_file_blob_path':
            return args?.id === newImage.id ? '/current.png' : null;
          case 'vfs_get_attachment_content':
            return { found: false, content: null };
          case 'vfs_get_file_content':
            return oldFallback;
          case 'read_file_bytes':
            return Uint8Array.of(1).buffer;
          default:
            throw new Error(`Unexpected command: ${command}`);
        }
      });

      const { rerender } = render(<ImageContentView node={oldImage} />);
      await waitFor(() => expect(invoke).toHaveBeenCalledWith('vfs_get_file_content', { fileId: oldImage.id }));
      rerender(<ImageContentView node={newImage} />);
      expect(await screen.findByRole('img', { name: newImage.name })).toHaveAttribute('src', 'blob:current');

      await act(async () => {
        if (outcome === 'rejects') reject(new Error('Attachment ID is not a file ID'));
        else resolve({ found: true, content: 'AQ==' });
      });

      expect(screen.getByRole('img', { name: newImage.name })).toHaveAttribute('src', 'blob:current');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).not.toHaveBeenCalled();
    },
  );
});

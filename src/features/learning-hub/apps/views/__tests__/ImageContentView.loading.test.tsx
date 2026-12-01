import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { DstuNode } from '@/dstu';
import ImageContentView from '../ImageContentView';

vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(),
  invoke: vi.fn(),
}));

function makeImage(id: string, name: string): DstuNode {
  return { id, name, path: `/${id}`, type: 'file', createdAt: 0, updatedAt: 0 };
}

describe('ImageContentView loading generation', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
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

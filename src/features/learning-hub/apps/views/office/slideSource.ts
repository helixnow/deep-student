import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import type { ZipByteSource } from '../../../../../../host/platform/zip/core/index.ts';

export interface SlideByteSource extends ZipByteSource {
  read(position: number, length: number, signal?: AbortSignal): Promise<Uint8Array>;
}

export type SlideSource = { path: string } | { fileId: string };

// Keep the existing desktop file grants. VFS blobs use their scoped media protocol.
export async function desktopSlideSource(input: SlideSource, signal: AbortSignal): Promise<SlideByteSource> {
  const path = 'path' in input ? input.path : await invoke<string | null>('vfs_get_file_blob_path', { id: input.fileId });
  if (!path) throw new Error('Missing presentation');
  const url = convertFileSrc(path, 'path' in input ? 'asset' : 'filestream');
  const head = await fetch(url, { method: 'HEAD', signal });
  const size = Number(head.headers.get('Content-Length'));
  if (!head.ok || !Number.isSafeInteger(size) || size < 4 || size > 256 * 1024 * 1024) {
    throw new Error('Invalid presentation size');
  }
  return {
    size,
    async read(position, length, requestSignal = signal) {
      if (!Number.isSafeInteger(position) || position < 0 || !Number.isSafeInteger(length)
        || length < 0 || length > 8 * 1024 * 1024 || position + length > size) {
        throw new Error('Invalid slide range');
      }
      const data = new Uint8Array(length);
      // The desktop asset protocol can truncate a single large range.
      for (let offset = 0; offset < length;) {
        const count = Math.min(512 * 1024, length - offset);
        const start = position + offset;
        const range = start + '-' + (start + count - 1);
        const response = await fetch(url, { headers: { Range: 'bytes=' + range }, signal: requestSignal });
        if (response.status !== 206 || response.headers.get('Content-Range') !== 'bytes ' + range + '/' + size
          || Number(response.headers.get('Content-Length')) !== count) {
          await response.body?.cancel();
          throw new Error('Invalid presentation range response');
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length !== count) throw new Error('Truncated slide range');
        data.set(bytes, offset);
        offset += count;
      }
      return data;
    },
  };
}

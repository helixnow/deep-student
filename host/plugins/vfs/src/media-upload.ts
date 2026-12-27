import type { BlobRepository } from '../../vfs-repos/api.ts';
import { fs } from './local-runtime.ts';

type MediaSource = string | Pick<ReturnType<typeof fs.takeStagedUpload>, 'path' | 'size'>;

export function* mediaChunks(source: MediaSource, limit: number): Generator<Uint8Array> {
  const label = typeof source === 'string' ? 'local upload source' : 'staged upload';
  // Memory-backed uploads materialize their chunks when path() is requested.
  const declared = typeof source === 'string' ? undefined : source.size();
  if (declared !== undefined && declared > limit) throw new Error(`File too large: ${declared} bytes (max: ${limit} bytes)`);
  let fd: number;
  try { fd = fs.openSync(typeof source === 'string' ? source : source.path(), 'r'); }
  catch (error) { throw new Error(`Failed to open ${label}: ${error instanceof Error ? error.message : String(error)}`); }
  try {
    const size = fs.fstatSync(fd).size;
    if (size > limit) throw new Error(`File too large: ${size} bytes (max: ${limit} bytes)`);
    const expected = declared ?? size;
    const buffer = new Uint8Array(256 * 1024);
    let total = 0;
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      total += read;
      if (total > expected) break;
      yield buffer.subarray(0, read);
    }
    if (total !== expected) throw new Error(`${label} changed on disk: expected ${expected} bytes, read ${total}`);
  } finally { fs.closeSync(fd); }
}

export function stageMediaBlob(blobs: BlobRepository, dir: string, source: MediaSource, limit: number) {
  return blobs.stageStream(dir, mediaChunks(source, limit), limit);
}

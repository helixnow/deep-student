import { isNativeMobileShell, isWebUiShell } from '@/utils/platform';

/**
 * Only the mobile Host resolves media IDs to paths in the active OPFS blob store.
 * Keep the snapshot disk-backed and let the mounted player own its object URL.
 */
export async function getMobileMediaBlob(blobPath: string, mimeType: string): Promise<Blob | null> {
  if (isWebUiShell() || !isNativeMobileShell()) return null;

  const parts = blobPath.split('/').slice(1);
  const type = mimeType.split(';')[0].trim().toLowerCase();
  if (
    !/^\/deep-student\/slots\/slot[AB]\/vfs_blobs\//.test(blobPath) ||
    parts.some(part => !part || part === '.' || part === '..' || /[\\\0]/.test(part)) ||
    !/^(audio|video)\/[a-z0-9.+-]+$/.test(type)
  ) {
    throw new Error('Invalid mobile media source');
  }

  const name = parts.pop()!;
  let dir = await navigator.storage.getDirectory();
  for (const part of parts) dir = await dir.getDirectoryHandle(part);
  const handle = await dir.getFileHandle(name);
  const file = await handle.getFile();
  // VFS blobs often have a .bin suffix. A typed slice does not read the bytes into JS.
  return file.type === type ? file : file.slice(0, file.size, type);
}

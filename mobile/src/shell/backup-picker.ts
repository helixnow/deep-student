import { normalizeSandboxPath, opfsExists, splitSandboxParts } from './opfs.ts';

/** The Host reserves a fresh temporary path for each selection. */
async function stageBackup(path: string, file: File): Promise<void> {
  const parts = splitSandboxParts(normalizeSandboxPath(path));
  const name = parts.pop();
  if (!name || !parts.length) throw new Error('Invalid backup path');
  if (await opfsExists(path)) throw new Error('Backup target already exists');
  let directory = await navigator.storage.getDirectory();
  for (const part of parts) directory = await directory.getDirectoryHandle(part, { create: true });
  const handle = await directory.getFileHandle(name, { create: true });
  if ((await handle.getFile()).size !== 0) throw new Error('Backup target already exists');

  const writable = await handle.createWritable();
  try {
    // Let OPFS read the selected File without buffering the whole archive in JS.
    await writable.write(file);
    await writable.close();
  } catch (error) {
    try {
      await writable.abort(error);
    } catch {
      // An errored stream can reject abort too. Preserve the original failure.
    }
    // A stale OPFS handle may now refer to another file. Never unlink by name.
    throw error;
  }
}

/** Select a backup and publish it to OPFS before returning its Host-visible path. */
export async function pickBackupFile(targetPath: string): Promise<{ path: string; name: string; size: number } | null> {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.zip,application/zip,application/x-zip-compressed';
  input.style.display = 'none';
  document.body.appendChild(input);
  const file = await new Promise<File | null>(resolve => {
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null), { once: true });
    input.addEventListener('cancel', () => resolve(null), { once: true });
    input.click();
  }).finally(() => input.remove());
  if (!file) return null;
  await stageBackup(targetPath, file);
  return { path: targetPath, name: file.name, size: file.size };
}

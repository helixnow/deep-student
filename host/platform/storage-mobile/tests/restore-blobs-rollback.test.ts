import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { mobileBackupFixture } from './mobile-backup-fixture.ts';

it('restores the original vfs_blobs when copying the archived attachments fails midway', async () => {
  const { backup, active, store, dbs } = await mobileBackupFixture();
  const blobs = join(active, 'vfs_blobs');
  await store.writeAtomic(join(blobs, 'a.bin'), 'A');
  await store.writeAtomic(join(blobs, 'b.bin'), 'B');
  const full = await backup.exportBackup('test');
  const stage = await backup.importArchive(full.zipPath, 'test', undefined, true);
  await store.rename(join(blobs, 'a.bin'), join(active, 'a.before'));
  await store.rename(join(blobs, 'b.bin'), join(active, 'b.before'));
  await store.writeAtomic(join(blobs, 'keep.pdf'), 'KEEP');
  await store.writeAtomic(join(blobs, 'sub', 'old.bin'), 'OLD', { createParents: true });
  const before = new Map([...dbs].map(([name, bytes]) => [name, bytes.slice()]));
  const open = store.openFile.bind(store);
  let writes = 0;
  vi.spyOn(store, 'openFile').mockImplementation(async (path, options) => {
    // Both files were verified at staging time. Fail only after replacing an active attachment.
    if (path.startsWith(`${blobs}/`) && path.endsWith('.bin') && ++writes === 2) throw new Error('attachment failed');
    return open(path, options);
  });
  await expect(backup.restoreArchive('test')).rejects.toThrow('attachment failed');
  const restored: Record<string, string> = {};
  for await (const entry of store.walk(blobs, { includeDirectories: false })) {
    restored[entry.relativePath] = await store.readText(entry.path);
  }
  expect(restored).toEqual({ 'keep.pdf': 'KEEP', 'sub/old.bin': 'OLD', 'file.pdf': 'original PDF' });
  const leftovers = [];
  for await (const entry of store.walk(stage.stageDir, { includeDirectories: false })) {
    if (entry.relativePath.startsWith('rollback/')) leftovers.push(entry.path);
  }
  expect(leftovers).toEqual([]);
  expect(dbs).toEqual(before);
});

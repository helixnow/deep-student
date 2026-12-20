import { expect, it, vi } from 'vitest';
import { mobileBackupFixture } from './mobile-backup-fixture.ts';

async function setup(failure: 'import' | 'rollback' | 'short-write' | 'rollback-short-write') {
  const release = vi.fn();
  const { backup: service, dbs: active, runtime } = await mobileBackupFixture(release);
  const full = await service.exportBackup('test');
  await service.importArchive(full.zipPath, 'test', undefined, true);
  const before = new Map([...active].map(([name, bytes]) => [name, bytes.slice()]));
  release.mockClear();
  release.mockImplementation(() => {
    // The lease cannot expose the active slot until all original bytes are back.
    expect(active).toEqual(before);
  });
  let injected = false;
  const original = runtime.importDb;
  vi.spyOn(runtime, 'importDb').mockImplementation(async (name, bytes) => {
    const count = await original(name, bytes);
    if (injected && failure === 'rollback') throw new Error('rollback failed');
    if (injected && failure === 'rollback-short-write') return count - 1;
    if (name === 'llm_usage' && !injected) {
      injected = true;
      if (failure === 'short-write') return count - 1;
      throw new Error('import failed');
    }
    return count;
  });
  return { service, active, before, release };
}

it('restores all overwritten database bytes before releasing maintenance after import failure', async () => {
  const { service, active, before, release } = await setup('import');
  await expect(service.restoreArchive('test')).rejects.toThrow('import failed');
  expect(active).toEqual(before);
  expect(release).toHaveBeenCalledOnce();
});

it('rolls back a short database write even when the underlying import resolved', async () => {
  const { service, active, before, release } = await setup('short-write');
  await expect(service.restoreArchive('test')).rejects.toThrow(/写入不完整.*llm_usage/);
  expect(active).toEqual(before);
  expect(release).toHaveBeenCalledOnce();
});

it.each(['rollback', 'rollback-short-write'] as const)('keeps maintenance held if rollback itself fails (%s)', async failure => {
  const { service, release } = await setup(failure);
  await expect(service.restoreArchive('test')).rejects.toBeInstanceOf(AggregateError);
  expect(release).not.toHaveBeenCalled();
});

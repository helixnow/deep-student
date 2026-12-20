import { mkdtemp, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createNodeFiles } from '../../files/index.ts';
import { MobileLocalRuntime } from '../../files/mobile-local-runtime.ts';
import { createStorageService } from '../../storage/service.ts';
import { mobileSyncFileTimes } from '../sync-file-times.ts';
import { localRuntime, setLocalRuntime } from '../../../plugins/sync/src/local-runtime.ts';
import { saveConflictCopy } from '../../../plugins/sync/src/workspace-sync.ts';
import { scanAssets } from '../../../plugins/sync/src/asset-paths.ts';
import { classifyAssets } from '../../../plugins/sync/src/unsynced-classification.ts';
import { localFs, setLocalFs } from '../../../plugins/sync-providers/src/local-fs.ts';

async function initialized() {
  const root = await mkdtemp(join(tmpdir(), 'dstu-mobile-sync-'));
  const files = createNodeFiles({ roots: [{ name: 'appData', path: root }], backupRoot: join(root, 'backups') });
  const oldPath = join(root, 'slots', 'slotA', 'notes_assets', '示意图.png');
  const part = oldPath + '.part';
  await files.writeAtomic(oldPath, 'original', { createParents: true });
  await files.writeAtomic(part, 'replacement');
  const runtime = new MobileLocalRuntime(root, () => files).views();
  await runtime.readyForSync();
  return { root, files, runtime, oldPath, part };
}

it('keeps the source timestamp through publication and a Worker restart, then accepts a later same-size edit', async ({ onTestFinished }) => {
  const { root, files, oldPath, part } = await initialized();
  const storage = createStorageService({ baseDir: root, dataLocalDir: root });
  onTestFinished(() => storage.dispose());
  const boot = () => new MobileLocalRuntime(root, () => files).views(undefined, () => storage.database('sync_state'));
  const first = boot();
  await first.readyForSync();
  const originalNs = 1_600_000_000_123_456_789n;
  await first.sync.setModifiedTime!(part, originalNs);
  await first.sync.rename(part, oldPath);
  expect(await first.sync.stat(oldPath)).toMatchObject({ mtimeMs: 1_600_000_000_123 });
  const second = boot();
  await second.readyForSync();
  expect(second.sync.statBigSync(oldPath).mtimeNs).toBe(originalNs);
  expect(await second.sync.stat(oldPath)).toMatchObject({ mtimeMs: 1_600_000_000_123 });
  await files.writeAtomic(oldPath, 'local edits');
  await utimes(oldPath, 1_800_000_000, 1_800_000_000);
  const third = boot();
  await third.readyForSync();
  expect(third.sync.statBigSync(oldPath).mtimeNs).toBe(1_800_000_000_000_000_000n);
  expect(new TextDecoder().decode(third.sync.readFileSync(oldPath))).toBe('local edits');
});

it('blocks synchronization on storage faults and permits a clean retry without replacing an existing attachment', async ({ onTestFinished }) => {
  const { root, files, oldPath, part } = await initialized();
  const storage = createStorageService({ baseDir: root, dataLocalDir: root });
  onTestFinished(() => storage.dispose());
  const db = storage.database('sync_state');
  const boot = () => new MobileLocalRuntime(root, () => files).views(undefined, () => db);
  const worker = boot();
  vi.spyOn(files, 'exists').mockRejectedValueOnce(new Error('storage access denied'));
  await expect(worker.readyForSync()).rejects.toThrow('storage access denied');
  vi.spyOn(db, 'all').mockImplementationOnce(() => { throw new Error('metadata unavailable'); });
  await expect(worker.readyForSync()).rejects.toThrow('metadata unavailable');
  await worker.readyForSync();
  const nanos = 1_600_000_000_100_000_000n;
  await worker.sync.setModifiedTime!(part, nanos);
  vi.spyOn(db, 'run').mockImplementationOnce(() => { throw new Error('device full'); });
  await expect(worker.sync.rename(part, oldPath)).rejects.toThrow('device full');
  expect(await files.readText(oldPath)).toBe('original');
  expect(await files.readText(part)).toBe('replacement');
  await worker.sync.rename(part, oldPath);
  const next = boot();
  await next.readyForSync();
  expect(next.sync.statBigSync(oldPath).mtimeNs).toBe(nanos);
});

it('uses content to distinguish same-size OPFS replacements within a millisecond in both diagnostics and sync', async ({ onTestFinished }) => {
  const { root, files, oldPath, part } = await initialized();
  const storage = createStorageService({ baseDir: root, dataLocalDir: root });
  const runtime = localRuntime(), provider = localFs();
  onTestFinished(() => { setLocalRuntime(runtime); setLocalFs(provider); storage.dispose(); });
  const boot = async () => {
    const worker = new MobileLocalRuntime(root, () => files).views(undefined, () => storage.database('sync_state'));
    setLocalRuntime(worker.sync); setLocalFs(worker.providerFiles);
    await worker.readyForSync();
    return worker;
  };
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const active = join(root, 'slots', 'slotA'), key = 'active/notes_assets/示意图.png';
  const remote = { updated_at: '', entries: new Map([[key, {
    sha256: hash('newer cloud'), size: 11n, updated_at: new Date(1_650_000_000_000).toISOString(),
    revision: 2n, cipher_sha256: null,
  }]]) };
  const report = () => classifyAssets(remote, active, root, false, { mobile: true });
  const scan = async () => (await scanAssets(active, root, { mobile: true }))[0].get(key)!;
  await utimes(part, 1_700_000_000, 1_700_000_000);
  const first = await boot();
  await first.sync.setModifiedTime!(part, 1_600_000_000_000_000_000n, hash('replacement'));
  await first.sync.rename(part, oldPath);
  await boot();
  expect(await report()).toMatchObject([{ kind: 'downloadPending', key }]);
  expect(Date.parse((await scan()).updated_at)).toBe(1_600_000_000_000);

  await files.writeAtomic(oldPath, 'local edits');
  await utimes(oldPath, 1_700_000_000, 1_700_000_000);
  const restarted = await boot();
  expect(await report()).toEqual([]);
  expect(Date.parse((await scan()).updated_at)).toBe(1_700_000_000_000);
  vi.spyOn(restarted.sync, 'statBigSync').mockImplementationOnce(() => { throw new Error('metadata denied'); });
  await expect(scan()).rejects.toThrow('metadata denied');
});

it('waits for durable publication and remembers the exact remote modified time in the worker', async () => {
  const { files, runtime, oldPath, part } = await initialized();
  const fs = runtime.sync;
  await fs.rename(part, oldPath);
  expect(await files.readText(oldPath)).toBe('replacement');
  const nanos = 1_600_000_000_123_456_789n;
  await fs.setModifiedTime!(oldPath, nanos);
  expect(fs.statBigSync(oldPath).mtimeNs).toBe(nanos);
  expect((await fs.statBig(oldPath)).mtimeNs).toBe(nanos);
  expect(await fs.stat(oldPath)).toMatchObject({ mtimeMs: 1_600_000_000_123 });
  await fs.writeFile(oldPath, new TextEncoder().encode('local edit'));
  expect(fs.statBigSync(oldPath).mtimeNs).not.toBe(nanos);
  expect(fs.statBigSync(oldPath).mtimeNs).toBe(BigInt(Math.trunc((await files.stat(oldPath)).modifiedMs)) * 1_000_000n);
});

it.each(['sync', 'providerFiles'] as const)('a failed %s rename or removal cannot appear successful or hide an old attachment', async port => {
  const { files, runtime, oldPath, part } = await initialized();
  vi.spyOn(files, 'rename').mockRejectedValueOnce(new Error('storage full'));
  const fs = runtime[port];
  await expect(fs.rename(part, oldPath)).rejects.toThrow('storage full');
  expect(new TextDecoder().decode(runtime.sync.readFileSync(oldPath))).toBe('original');
  expect(new TextDecoder().decode(runtime.sync.readFileSync(part))).toBe('replacement');
  expect(await files.readText(oldPath)).toBe('original');
  vi.spyOn(files, 'rm').mockRejectedValueOnce(new Error('storage locked'));
  await expect(fs.rm(oldPath, { force: true })).rejects.toThrow('storage locked');
  expect(new TextDecoder().decode(runtime.sync.readFileSync(oldPath))).toBe('original');
  expect(await files.readText(oldPath)).toBe('original');
  await fs.rename(part, oldPath);
  expect(await files.readText(oldPath)).toBe('replacement');
});

it('waits for a durable conflict copy, including two different conflicts in one millisecond', async ({ onTestFinished }) => {
  const { files, runtime, oldPath, part } = await initialized();
  const previous = localRuntime();
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_770_000_000_000);
  onTestFinished(() => { setLocalRuntime(previous); now.mockRestore(); });
  setLocalRuntime(runtime.sync);
  vi.spyOn(files, 'writeAtomic').mockRejectedValueOnce(new Error('storage full'));
  await expect(saveConflictCopy(oldPath, 'peer')).rejects.toThrow('storage full');
  expect(await files.readText(oldPath)).toBe('original');
  await saveConflictCopy(oldPath, 'peer');
  await runtime.sync.rename(part, oldPath);
  await saveConflictCopy(oldPath, 'peer');
  const folder = join(oldPath, '..');
  const copies = (await files.readDir(folder)).filter(entry => entry.name.includes('.conflict-'));
  expect(copies).toHaveLength(2);
  expect((await Promise.all(copies.map(entry => files.readText(join(folder, entry.name))))).sort())
    .toEqual(['original', 'replacement']);
});

it('reclaims only abandoned private upload files after acquiring the pool, once for concurrent sync callers', async ({ onTestFinished }) => {
  const { root, files, oldPath } = await initialized();
  const storage = createStorageService({ baseDir: root, dataLocalDir: root });
  onTestFinished(() => storage.dispose());
  const boot = () => new MobileLocalRuntime(root, () => files).views(undefined, () => storage.database('sync_state'));
  const owner = boot(), staging = owner.sync.tmpDir('upload');
  const orphan = join(staging, 'ds-sync-up-abc12345', 'source.tmp');
  const partial = join(staging, 'dsbk-up-bcde1234', '.payload.tmp.0f10a210cd8e.tmp');
  const keep = [
    join(owner.sync.tmpDir(), 'ds-sync-up-abc12345', 'source.tmp'),
    join(staging, 'unrelated', 'source.tmp'),
    join(staging, 'ds-sync-up-1234abcd', 'source.tmp'),
    join(staging, 'ds-sync-up-1234abcd', 'study.md'),
    join(staging, 'dsbk-up-4567abcd', 'source.tmp'),
    join(staging, 'dsbk-up-9876abcd', '.payload.tmp.other.tmp'),
  ];
  for (const path of [orphan, partial, ...keep]) await files.writeAtomic(path, 'existing', { createParents: true });
  const denied = new MobileLocalRuntime(root, () => files).views(undefined, () => { throw new Error('pool locked'); });
  await expect(denied.readyForSync()).rejects.toThrow('pool locked');
  expect(await files.readText(orphan)).toBe('existing');
  const reads = vi.spyOn(files, 'readDir');
  await Promise.all([owner.readyForSync(), owner.readyForSync()]);
  expect(reads.mock.calls.filter(([path]) => path === staging)).toHaveLength(1);
  expect(await files.exists(orphan)).toBe(false);
  expect(await files.exists(partial)).toBe(false);
  const live = join(await owner.sync.mkdtemp(join(staging, 'ds-sync-up-')), 'source.tmp');
  await owner.sync.copyFileDurably(oldPath, live);
  await owner.readyForSync();
  expect(await files.readText(live)).toBe('original');
  await boot().readyForSync();
  expect(await files.exists(live)).toBe(false);
  for (const path of keep) expect(await files.readText(path)).toBe('existing');
});

it('recovers interrupted WebView publications by verified content and exact placeholder metadata', async ({ onTestFinished }) => {
  const { root, files, oldPath } = await initialized();
  const storage = createStorageService({ baseDir: root, dataLocalDir: root });
  onTestFinished(() => storage.dispose());
  const boot = () => new MobileLocalRuntime(root, () => files).views(undefined, () => storage.database('sync_state'));
  const times = mobileSyncFileTimes(storage.database('sync_state'));
  const sourceNs = 1_600_000_000_123_000_000n;
  const hash = createHash('sha256').update('verified').digest('hex');
  const begin = (path: string, existed = false) => {
    times.remember(path, 1_680_000_000_000, 8, hash, sourceNs);
    const copy = times.webViewCopy(path, 1_680_000_000_000, 8, hash);
    copy.begin(existed);
    return copy;
  };
  begin(oldPath, true); // Existing target, interrupted before replacing it.
  const committed = oldPath + '.committed';
  begin(committed);
  await files.writeAtomic(committed, 'verified'); // Interrupted after close, before metadata update.
  const legacy = oldPath + '.legacy', incomplete = legacy + '.pending';
  times.webViewCopy(legacy, 1_680_000_000_000, 8, hash, true).begin(false);
  await files.writeAtomic(legacy, 'verified');
  await utimes(legacy, 1_730_000_000, 1_730_000_000);
  const withoutTime = times.webViewCopy(incomplete, 1_680_000_000_000, 8, hash, true);
  withoutTime.begin(false);
  await files.writeAtomic(incomplete, '');
  withoutTime.placeholder((await files.stat(incomplete)).modifiedMs);
  const empty = oldPath + '.empty', emptyHash = createHash('sha256').update('').digest('hex');
  times.remember(empty, 1_680_000_000_000, 0, emptyHash, sourceNs);
  times.webViewCopy(empty, 1_680_000_000_000, 0, emptyHash).begin(false);
  await files.writeAtomic(empty, '');
  const pending = oldPath + '.pending', edited = oldPath + '.edited';
  for (const path of [pending, edited]) {
    const copy = begin(path);
    await files.writeAtomic(path, '');
    await utimes(path, 1_700_000_000, 1_700_000_000);
    copy.placeholder((await files.stat(path)).modifiedMs);
  }
  await files.writeAtomic(edited, ''); // An explicit later empty edit must be preserved.
  await utimes(edited, 1_710_000_000, 1_710_000_000);
  for (const worker of [boot(), boot()]) {
    await worker.readyForSync();
    expect(await files.readText(oldPath)).toBe('original');
    expect(await files.exists(pending)).toBe(false);
    expect(await files.exists(incomplete)).toBe(false);
    expect(await files.readText(empty)).toBe('');
    expect(worker.sync.statBigSync(empty, emptyHash).mtimeNs).toBe(sourceNs);
    expect(worker.sync.statBigSync(legacy, hash).mtimeNs).toBe(1_730_000_000_000_000_000n);
    expect(await files.readText(edited)).toBe('');
    expect(worker.sync.statBigSync(committed, hash).mtimeNs).toBe(sourceNs);
  }
  const uncertain = oldPath + '.uncertain';
  begin(uncertain);
  await files.writeAtomic(uncertain, ''); // Handle created, but the placeholder time was not recorded.
  const retry = boot();
  await expect(retry.readyForSync()).rejects.toThrow('已保留中断下载');
  await retry.readyForSync();
  expect(await files.exists(uncertain)).toBe(false);
  expect((await files.readDir(join(oldPath, '..'))).filter(e => e.path.startsWith(uncertain + '.conflict-'))).toHaveLength(1);
});

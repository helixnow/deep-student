import { mkdtemp, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createOpfsFiles, mobileRoots } from '../../files/opfs.ts';
import { createFakeOpfs } from '../../files/tests/__fixtures__/fake-opfs.ts';
import { createNodeFiles } from '../../files/index.ts';
import { createWebCrypto } from '../../crypto/web.ts';
import { createMobileSyncCrypto } from '../sync-crypto.ts';
import { createPayloadCodec } from '../../../plugins/sync/src/payload.ts';
import { downloadFileObject } from '../../../plugins/sync/src/file-transfer.ts';
import { cleanupStaleParts, contentKeyedPartPath, openDownloadFile, reserveDownloadPart, type CloudStorage } from '../../../plugins/sync-providers/api.ts';
import { MobileLocalRuntime } from '../../files/mobile-local-runtime.ts';
import { SqliteDatabase } from '../../storage/database.ts';
import { PROFILES } from '../../storage/profiles.ts';
import type { SyncStateStore } from '../../../plugins/sync-support/api.ts';
import { syncAssetsWithTombstones, type AssetTombstoneSyncOptions } from '../../../plugins/sync/src/file-tombstone-sync.ts';
import { ASSET_OBJECT_PREFIX, downloadAssetsManifest, publishAssetManifest } from '../../../plugins/sync/src/asset-manifest.ts';
import { createStorageService } from '../../storage/service.ts';
import { mobileSyncFileTimes } from '../sync-file-times.ts';
import { localRuntime, setLocalRuntime } from '../../../plugins/sync/src/local-runtime.ts';
import { saveConflictCopy } from '../../../plugins/sync/src/workspace-sync.ts';
import { scanAssets } from '../../../plugins/sync/src/asset-paths.ts';
import { classifyAssets } from '../../../plugins/sync/src/unsynced-classification.ts';
import { clearCancelToken, setCancelToken } from '../../../plugins/sync-providers/src/traits.ts';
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

async function mobileDownload(encrypted = true, timed = false) {
  const { root, files, runtime: initial, oldPath } = await initialized();
  const state = timed ? createStorageService({ baseDir: root, dataLocalDir: root }) : undefined;
  if (state) onTestFinished(() => state.dispose());
  let runtime = initial;
  const restart = async () => {
    runtime = new MobileLocalRuntime(root, () => files).views(undefined, state && (() => state.database('sync_state')));
    await runtime.readyForSync();
    setLocalRuntime(runtime.sync);
    setLocalFs(runtime.providerFiles);
    return runtime;
  };
  const previous = localRuntime(), provider = localFs();
  const mobile = createMobileSyncCrypto(files, createWebCrypto(), () => runtime);
  const codec = await createPayloadCodec({ ...mobile, createFileCipherSession: password =>
    mobile.createFileCipherSession(password, { mCost: 32, tCost: 2, pCost: 1 }) }, encrypted ? 'round-trip' : null);
  const data = Buffer.from('book'), hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const encoded = await codec.encode(data);
  const storage = {
    supportsResumableDownload: () => false,
    async getFile(_key: string, path: string) {
      await runtime.providerFiles.writeFile(path, encoded);
      return hash(encoded);
    },
  } as unknown as CloudStorage;
  onTestFinished(() => { setLocalRuntime(previous); setLocalFs(provider); codec.dispose(); });
  if (state) await restart();
  else { setLocalRuntime(runtime.sync); setLocalFs(runtime.providerFiles); }
  const download = (cancel: () => boolean, check?: (path: string) => Promise<void>, expected: string | null = hash(data)) =>
    downloadFileObject(storage, 'book', oldPath, expected, encrypted ? hash(encoded) : null, codec, cancel, null, 'book', 4n, check, '2025-03-03T00:00:00Z');
  return { root, files, runtime, oldPath, download, encoded, restart };
}

it.each([
  ['reservation', 'released'], ['reservation', 'held'], ['reservation', 'replaced'], ['reservation', 'edited'],
  ['plaintext', 'released'], ['plaintext', 'held'], ['plaintext', 'replaced'], ['plaintext', 'edited'],
] as const)('rechecks a locked OPFS %s on cancellation (%s)', async (kind, mode) => {
  const root = '/deep-student', dir = root + '/slots', dest = dir + '/book';
  const files = createOpfsFiles({ root: createFakeOpfs(), roots: mobileRoots(root) });
  await files.writeText(dest, 'original', { createParents: true });
  const previous = localRuntime(), provider = localFs();
  onTestFinished(() => { setLocalRuntime(previous); setLocalFs(provider); });
  const boot = async () => {
    const runtime = new MobileLocalRuntime(root, () => files).views();
    await runtime.readyForSync();
    setLocalRuntime(runtime.sync);
    setLocalFs(runtime.providerFiles);
    return runtime;
  };
  let runtime = await boot();
  const encrypted = kind === 'plaintext';
  const mobile = createMobileSyncCrypto(files, createWebCrypto(), () => runtime);
  const codec = await createPayloadCodec({ ...mobile, createFileCipherSession: password =>
    mobile.createFileCipherSession(password, { mCost: 32, tCost: 2, pCost: 1 }) }, encrypted ? 'round-trip' : null);
  onTestFinished(() => codec.dispose());
  const bytes = await codec.encode(Buffer.from('book'));
  const digest = createHash('sha256').update(bytes).digest('hex');
  const part = contentKeyedPartPath(dest, digest);
  const offsets: number[] = [];
  const getFileResumable: CloudStorage['getFileResumable'] = async (_key, path, start, _progress, verify) => {
    offsets.push(start);
    if (start === bytes.length) return start;
    const file = await openDownloadFile(path, start, verify);
    try { await file.write(bytes.subarray(start)); await file.sync(); } finally { await file.close(); }
    return start;
  };
  const storage: Partial<CloudStorage> = {
    supportsManagedDownload: () => true, supportsResumableDownload: () => true,
    stat: async key => ({ key, size: bytes.length, lastModified: '2025-03-03T00:00:00Z' }), getFileResumable,
  };
  let plain = '';
  const download = (cancel: boolean) => downloadFileObject(storage as CloudStorage, 'book', dest, encrypted ? null : digest,
    encrypted ? digest : null, codec, () => cancel && (encrypted ? !!plain : runtime.sync.existsSync(part)),
    null, 'book', 4n, path => { plain = path; });

  const rm = files.rm.bind(files);
  const rounds = mode === 'released' ? 4 : 1;
  for (let round = 0; round < rounds; round++) {
    plain = '';
    let attempts = 0;
    const failures: unknown[] = [];
    const spy = vi.spyOn(files, 'rm').mockImplementation(async (path, options) => {
      if (path !== (encrypted ? plain : part) || ++attempts > 1) return rm(path, options);
      const lock = await files.openFile(path, { mode: 'readWrite' });
      if (mode === 'held') onTestFinished(() => lock.close());
      try { await rm(path, options); }
      catch (error) { failures.push(error); throw error; }
      finally {
        if (mode === 'edited') await lock.write(Buffer.from('memo'), 0);
        if (mode !== 'held') await lock.close();
        if (mode === 'replaced') runtime.vfs.writeFileSync(path, Buffer.from(encrypted ? 'book' : ''));
      }
    });
    await expect(download(true)).rejects.toThrow(/cancel/);
    spy.mockRestore();
    await runtime.flushPending();
    expect(failures).toMatchObject([{ operation: 'rm', kind: 'Other', osCode: 'NoModificationAllowedError' }]);
    expect(attempts).toBe(mode === 'released' || mode === 'held' ? 2 : 1);
    const path = encrypted ? plain : part;
    expect(await files.readText(dest)).toBe('original');
    expect(await files.exists(path)).toBe(mode !== 'released');
    expect(runtime.sync.existsSync(path)).toBe(mode !== 'released');
    const entries = await files.readDir(dir);
    expect(entries.filter(entry => entry.name.startsWith('.download-'))).toHaveLength(encrypted ? 1 : 0);
    if (encrypted) expect(await files.readBytes(part)).toEqual(new Uint8Array(bytes));
    if (mode !== 'released') {
      const kept = mode === 'edited' ? 'memo' : encrypted ? 'book' : '';
      expect(await files.readText(path)).toBe(kept);
      runtime = await boot();
      expect(new TextDecoder().decode(runtime.sync.readFileSync(path))).toBe(kept);
      return;
    }
  }
  expect(offsets).toEqual(encrypted ? [0, bytes.length, bytes.length, bytes.length] : []);
  await download(false);
  expect(offsets.at(-1)).toBe(encrypted ? bytes.length : 0);
  expect(await files.readText(dest)).toBe('book');
  expect((await files.readDir(dir)).map(entry => entry.name)).toEqual(['book']);
  runtime = await boot();
  expect(runtime.sync.readdirSync(dir)).toEqual(['book']);
  expect(new TextDecoder().decode(runtime.sync.readFileSync(dest))).toBe('book');
});

it.each([
  [false, 'read'], [true, 'read'], [false, 'timestamp'], [true, 'timestamp'],
] as const)('honors the original cancellation during mobile publication (encrypted %s, %s)', async (encrypted, phase) => {
  const { files, runtime, oldPath, download, encoded, restart } = await mobileDownload(encrypted, true);
  const signal = new AbortController();
  setCancelToken(signal.signal);
  onTestFinished(clearCancelToken);
  const rename = vi.spyOn(files, 'rename');
  const openRead = files.openRead.bind(files);
  let source = '', interrupted = false, reading = false;
  const interrupt = () => {
    interrupted = true;
    signal.abort();
    setCancelToken(new AbortController().signal);
  };
  vi.spyOn(files, 'openRead').mockImplementation(async (path, options) => {
    const stream = await openRead(path, options);
    if (path === source) {
      reading = true;
      if (phase === 'read' && !interrupted) interrupt();
    }
    return stream;
  });
  const stat = files.stat.bind(files);
  let afterRead = 0;
  vi.spyOn(files, 'stat').mockImplementation(async (path, options) => {
    const info = await stat(path, options);
    // First the end of the stream is checked, then publication reads the source timestamp.
    if (reading && path === source && phase === 'timestamp' && ++afterRead === 2) interrupt();
    return info;
  });
  await expect(download(() => false, async path => { source = path; })).rejects.toThrow(/取消|cancel/);
  expect(interrupted).toBe(true);
  expect(rename.mock.calls.some(([, dest]) => dest === oldPath)).toBe(false);
  expect(await files.readText(oldPath)).toBe('original');
  expect(new TextDecoder().decode(runtime.sync.readFileSync(oldPath))).toBe('original');
  const hash = createHash('sha256').update(encoded).digest('hex');
  const part = contentKeyedPartPath(oldPath, hash);
  if (encrypted) expect(await files.exists(source)).toBe(false);
  expect(await files.readBytes(part)).toEqual(new Uint8Array(encoded));
  const next = await restart();
  expect(new TextDecoder().decode(next.sync.readFileSync(oldPath))).toBe('original');
  const retry = await reserveDownloadPart(oldPath, part, 'book', hash);
  expect(retry.path).toBe(part);
  expect((await retry.check(hash)).size).toBe(encoded.length);
  await retry.pause(hash);
  await download(() => false);
  expect(await files.readText(oldPath)).toBe('book');
  expect(await files.exists(part)).toBe(false);
  const published = await restart();
  expect(new TextDecoder().decode(published.sync.readFileSync(oldPath))).toBe('book');
  const digest = createHash('sha256').update(published.sync.readFileSync(oldPath)).digest('hex');
  expect(published.sync.statBigSync(oldPath, digest).mtimeNs).toBe(BigInt(Date.parse('2025-03-03T00:00:00Z')) * 1_000_000n);
});

it.each(['worker', 'physical', 'created'])('preserves an edit during mobile publication after the conflict copy (%s)', async mode => {
  const { files, oldPath, download, restart } = await mobileDownload(mode === 'physical');
  const time = 1_700_000_000;
  await utimes(oldPath, time, time);
  const runtime = await restart();
  if (mode === 'created') await runtime.sync.rm(oldPath);
  const openRead = files.openRead.bind(files);
  let source = '', edited = false;
  vi.spyOn(files, 'openRead').mockImplementation(async (path, options) => {
    const stream = await openRead(path, options);
    if (!edited && path === source) {
      edited = true;
      if (mode === 'worker') runtime.vfs.writeFileSync(oldPath, Buffer.from('new edit'));
      else {
        await files.writeAtomic(oldPath, 'new edit');
        await utimes(oldPath, time, time);
      }
    }
    return stream;
  });
  await expect(download(() => false, async path => {
    await saveConflictCopy(oldPath, 'device');
    source = path;
  })).rejects.toThrow();
  expect(edited).toBe(true);
  await runtime.readyForSync();
  expect(await files.readText(oldPath)).toBe('new edit');
  if (mode === 'worker') expect(new TextDecoder().decode(runtime.sync.readFileSync(oldPath))).toBe('new edit');
  const folder = join(oldPath, '..'), entries = await files.readDir(folder);
  const copies = entries.filter(entry => entry.name.includes('.conflict-'));
  expect(copies).toHaveLength(mode === 'created' ? 0 : 1);
  if (copies.length) expect(await files.readText(join(folder, copies[0]!.name))).toBe('original');
  expect(entries.filter(entry => entry.name.startsWith('.download-'))).toHaveLength(1);
  const next = await restart();
  expect(new TextDecoder().decode(next.sync.readFileSync(oldPath))).toBe('new edit');
});

it.each([false, true])('keeps a physical replacement of the decrypted download on publication or cancellation (cancel %s)', async (cancel) => {
  const { files, runtime, oldPath, download } = await mobileDownload();
  let cancelled = false, plain = '';
  const replace = async (path: string) => {
    plain = path;
    expect(await files.readText(path)).toBe('book');
    await files.writeAtomic(path, 'memo');
    cancelled = cancel;
  };
  await expect(download(() => cancelled, replace)).rejects.toThrow(cancel ? /cancel/ : /替换/);
  expect(await files.readText(plain)).toBe('memo');
  expect(await files.readText(oldPath)).toBe('original');
  expect(new TextDecoder().decode(runtime.sync.readFileSync(oldPath))).toBe('original');
});

it.each(['swap', 'no checksum', 'read error'])('checks the decrypted download before accepting its first Worker revision (%s)', async mode => {
  const { files, runtime, oldPath, download } = await mobileDownload();
  const load = runtime.loadPersistedFile.bind(runtime);
  let plain = '';
  runtime.loadPersistedFile = async path => {
    plain = path;
    expect(await files.readText(path)).toBe('book');
    if (mode === 'read error') vi.spyOn(files, 'stat').mockRejectedValueOnce(Object.assign(new Error('read failed'), { code: 'EIO' }));
    else await files.writeAtomic(path, 'memo');
    await load(path);
  };
  const publish = vi.fn();
  await expect(download(() => false, publish, mode === 'no checksum' ? null : undefined))
    .rejects.toThrow(mode === 'read error' ? /read failed/ : /变化/);
  expect(publish).not.toHaveBeenCalled();
  expect(await files.readText(oldPath)).toBe('original');
  expect(plain).toBeTruthy();
  if (mode === 'read error') expect(await files.exists(plain)).toBe(false);
  else expect(await files.readText(plain)).toBe('memo');
});

it('rechecks the same decrypted download after a cleanup read fails during cancellation', async () => {
  const { files, oldPath, download } = await mobileDownload();
  let plain = '';
  await expect(download(() => !!plain, async path => {
    plain = path;
    vi.spyOn(files, 'openRead').mockRejectedValueOnce(Object.assign(new Error('read failed'), { code: 'EIO' }));
  })).rejects.toThrow('cancel');
  expect(await files.exists(plain)).toBe(false);
  expect(await files.readText(oldPath)).toBe('original');
});

it.each([false, true])('retains a cleanup receipt for a published download until restart (replaced %s)', async replaced => {
  const { root, files, oldPath, download, encoded } = await mobileDownload();
  const rm = files.rm.bind(files);
  let part = '';
  vi.spyOn(files, 'rm').mockImplementation(async (path, options) => {
    if (!part && path.endsWith('.ds-dl.part')) {
      part = path;
      expect(await files.readText(oldPath)).toBe('book');
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    await rm(path, options);
  });
  await download(() => false);
  expect(await files.readText(oldPath)).toBe('book');
  expect(await files.readBytes(part)).toEqual(encoded);
  const memo = new Uint8Array(encoded.length).fill(91);
  if (replaced) await files.writeAtomic(part, memo);
  const next = new MobileLocalRuntime(root, () => files).views();
  await next.readyForSync();
  setLocalFs(next.providerFiles);
  await cleanupStaleParts(oldPath, null);
  if (replaced) expect(await files.readBytes(part)).toEqual(memo);
  else expect(await files.exists(part)).toBe(false);
  expect(await files.readText(oldPath)).toBe('book');
});

it.each([false, true])('isolates a legacy download from an existing directory and leaves unexpected children alone (offline %s)', async offline => {
  const { files, runtime, oldPath } = await initialized();
  const previous = localRuntime(), provider = localFs(), local = runtime.providerFiles;
  const random = 0.441780391;
  const occupied = join(local.tmpDir(), 'ds-sync-download-' + random.toString(36).slice(2, 10));
  const note = join(occupied, 'notes.md');
  await files.writeAtomic(note, 'old note', { createParents: true });
  const codec = await createPayloadCodec(undefined, null);
  const digest = createHash('sha256').update('book').digest('hex');
  let scratch = '';
  const storage = {
    supportsResumableDownload: () => false,
    async getFile(_key: string, path: string) {
      scratch = path;
      await files.writeAtomic(path + '.md', 'new note', { createParents: true });
      if (offline) throw new Error('offline');
      await local.writeFile(path, Buffer.from('book'));
      return digest;
    },
  } as unknown as CloudStorage;
  setLocalRuntime(runtime.sync);
  setLocalFs({ ...local, async mkdtemp(prefix) {
    const stub = vi.spyOn(Math, 'random').mockReturnValue(random);
    try { return await local.mkdtemp(prefix); } finally { stub.mockRestore(); }
  } });
  try {
    const transfer = downloadFileObject(storage, 'book', oldPath, digest, null, codec, () => false, null, 'book');
    if (offline) await expect(transfer).rejects.toThrow('offline');
    else await transfer;
    expect(scratch).not.toBe(join(occupied, 'payload'));
    expect(await files.readText(note)).toBe('old note');
    expect(await files.readText(scratch + '.md')).toBe('new note');
    expect(await files.exists(scratch)).toBe(false);
    expect(await files.readText(oldPath)).toBe(offline ? 'original' : 'book');
  } finally { setLocalRuntime(previous); setLocalFs(provider); codec.dispose(); }
});

async function webViewDownload(encrypted: boolean, fresh = false, db?: SqliteDatabase) {
  const root = '/deep-student', active = root + '/slots', dir = active + '/documents', dest = dir + '/book';
  const disk = createFakeOpfs(), app = await disk.getDirectoryHandle('deep-student', { create: true });
  const slots = await app.getDirectoryHandle('slots', { create: true });
  const folder = await slots.getDirectoryHandle('documents', { create: true });
  vi.spyOn(disk, 'getDirectoryHandle').mockResolvedValue(app);
  const getDir = app.getDirectoryHandle.bind(app);
  vi.spyOn(app, 'getDirectoryHandle').mockImplementation((name, opts) =>
    name === 'slots' ? Promise.resolve(slots) : getDir(name, opts));
  const getSlotDir = slots.getDirectoryHandle.bind(slots);
  vi.spyOn(slots, 'getDirectoryHandle').mockImplementation((name, opts) =>
    name === 'documents' ? Promise.resolve(folder) : getSlotDir(name, opts));
  const files = createOpfsFiles({ root: disk, roots: mobileRoots(root) });
  if (!fresh) await files.writeText(dest, 'original');
  const previous = localRuntime(), provider = localFs();
  const boot = async () => {
    const runtime = new MobileLocalRuntime(root, () => files).views(undefined, db && (() => db));
    await runtime.readyForSync();
    setLocalRuntime(runtime.sync);
    setLocalFs(runtime.providerFiles);
    return runtime;
  };
  const runtime = await boot();
  const mobile = createMobileSyncCrypto(files, createWebCrypto(), () => runtime);
  const codec = await createPayloadCodec({ ...mobile, createFileCipherSession: password =>
    mobile.createFileCipherSession(password, { mCost: 32, tCost: 2, pCost: 1 }) }, encrypted ? 'round-trip' : null);
  onTestFinished(() => { setLocalRuntime(previous); setLocalFs(provider); codec.dispose(); });
  const bytes = await codec.encode(Buffer.from('book'));
  const digest = createHash('sha256').update(bytes).digest('hex');
  const part = contentKeyedPartPath(dest, digest);
  return { root, active, dir, dest, folder, files, runtime, boot, codec, bytes, digest, part };
}

it.each(['move', 'copy', 'edit before move', 'edit before close'])('guards the previous prefix during a staged mobile download (%s)', async mode => {
  const { folder, files, runtime, part, dest, dir, boot } = await webViewDownload(false);
  const fs = runtime.providerFiles;
  await (await fs.open(part, 'wx')).close();
  const first = await fs.open(part, 'r+');
  await first.write(Buffer.from('he'));
  await first.close();
  const handle = await fs.open(part, 'r+');
  await handle.write(Buffer.from('llo'), 0, 3, 2);
  const open = folder.getFileHandle.bind(folder);
  const fallback = mode === 'copy' || mode === 'edit before close';
  let edited = false, moves = 0, closes = 0, aborts = 0;
  vi.spyOn(folder, 'getFileHandle').mockImplementation(async (name, options) => {
    const entry = await open(name, options);
    const read = entry.getFile.bind(entry), move = entry.move!;
    if (dir + '/' + name === part) {
      entry.createWritable = async () => {
        const chunks: Uint8Array[] = [];
        return {
          async write(data) {
            chunks.push(data.slice());
            if (mode === 'edit before close' && !edited) {
              edited = true;
              await files.writeText(part, 'me');
            }
          },
          async close() { await files.writeBytes(part, Buffer.concat(chunks)); closes++; },
          async abort() { aborts++; },
        };
      };
    }
    if (name.endsWith('.tmp') && options?.create) {
      entry.getFile = async () => {
        const file = await read();
        if (!edited && mode === 'edit before move') {
          edited = true;
          await files.writeText(part, 'me');
        }
        return file;
      };
      if (fallback) entry.createWritable = async () => { throw new Error('unexpected source write'); };
      entry.move = async (parent, to) => {
        if (fallback) throw new DOMException('move unavailable', 'NotAllowedError');
        await move(parent, to);
        moves++;
      };
    }
    return entry;
  });
  if (mode.startsWith('edit')) await expect(handle.close()).rejects.toThrow('File changed after it was opened');
  else await handle.close();
  expect(edited).toBe(mode.startsWith('edit'));
  expect([moves, closes, aborts]).toEqual([Number(mode === 'move'), Number(mode === 'copy'), Number(mode === 'edit before close')]);
  expect(await files.readText(part)).toBe(edited ? 'me' : 'hello');
  expect(await files.readText(dest)).toBe('original');
  const reopened = await boot();
  expect(Buffer.from(await reopened.providerFiles.readFile(part)).toString()).toBe(edited ? 'me' : 'hello');
});

async function webViewAssets(encrypted: boolean) {
  const db = new SqliteDatabase({ path: ':memory:', name: 'sync_state', profile: PROFILES.plain });
  onTestFinished(() => db.close());
  const fixture = await webViewDownload(encrypted, true, db);
  const { root, active, runtime, codec } = fixture;
  const key = 'active/documents/book', first = '2021-02-03T00:00:00Z', later = '2022-03-04T00:00:00Z';
  const hash = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
  const objects = new Map<string, Uint8Array>();
  const writes: string[] = [], offsets: number[] = [];
  objects.set('data_governance/instance.json', Buffer.from(JSON.stringify({
    instance_id: globalThis.crypto.randomUUID(), format_version: 4, created_at: first,
  })));
  const storage: Partial<CloudStorage> = {
    providerName: () => 'memory', instanceBindingHint: () => 'memory',
    get: async name => objects.get(name) ?? null,
    put: async (name, data) => { writes.push(name); objects.set(name, data); },
    listOutcome: async prefix => ({ truncated: false, files: [...objects.keys()].filter(name => name.startsWith(prefix + '/'))
      .map(key => ({ key, size: objects.get(key)!.length, lastModified: first })) }),
    stat: async key => objects.has(key) ? { key, size: objects.get(key)!.length, lastModified: first } : null,
    putFile: async (name, path) => {
      const data = await runtime.providerFiles.readFile(path);
      writes.push(name);
      objects.set(name, data);
      return hash(data);
    },
    supportsManagedDownload: () => true, supportsResumableDownload: () => true,
    async getFileResumable(name, path, start, _progress, verify) {
      const data = objects.get(name)!;
      offsets.push(start);
      if (start < data.length) {
        const file = await openDownloadFile(path, start, verify);
        try { await file.write(data.subarray(start)); await file.sync(); } finally { await file.close(); }
      }
      return start;
    },
  };
  const cloud = storage as CloudStorage;
  const options: AssetTombstoneSyncOptions = {
    deviceId: 'mobile', codec, mobile: true, isCancelled: () => false,
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
    openState: () => ({ bindInstance: vi.fn() } as unknown as SyncStateStore),
    tombstones: {
      downloadAssetTombstones: async () => ({ entries: {}, updated_at: '' }),
      downloadAssetTombstonesAfter: async () => [{ entries: {}, updated_at: '' }, []],
      pathModifiedAfter: vi.fn(), validateTombstoneTimestamp: vi.fn(),
    },
  };
  const sync = (direction: 'Download' | 'Bidirectional') => syncAssetsWithTombstones(cloud, active, root, direction, options);
  const publish = async (text: string, revision: bigint, updated_at: string) => {
    const data = await codec.encode(Buffer.from(text)), object = ASSET_OBJECT_PREFIX + '/' + hash(data);
    objects.set(object, data);
    await publishAssetManifest(cloud, { updated_at, entries: new Map([[key, {
      sha256: hash(text), size: BigInt(text.length), updated_at, revision, device_id: 'peer',
      object_key: object, base_sha256: revision === 1n ? null : hash('book'),
      cipher_sha256: encrypted ? hash(data) : null, cipher_size: encrypted ? BigInt(data.length) : null,
    }]]) }, options);
    writes.length = 0;
    return data.length;
  };
  const length = await publish('book', 1n, first);
  const winner = async () => (await downloadAssetsManifest(cloud, options)).entries.get(key)!;
  return { ...fixture, key, first, later, hash, objects, writes, offsets, sync, publish, winner, length };
}

it.each(['unchanged', 'source', 'target', 'created', 'abort', 'new token', 'lease lost'].flatMap(
  mode => [false, true].map(encrypted => ({ mode, encrypted })),
))('checks both files and the original task before native move ($mode, encrypted $encrypted)', async ({ mode, encrypted }) => {
  const { dir, dest, folder, files, runtime, boot, sync, publish, later, writes } = await webViewAssets(encrypted);
  const fresh = mode === 'created';
  if (!fresh) {
    expect((await sync('Download')).downloaded).toBe(1);
    await publish('next', 2n, later);
  }
  const token = new AbortController();
  let lost = false;
  setCancelToken(token.signal, () => { if (lost) throw new Error('lease lost'); });
  onTestFinished(clearCancelToken);
  const rename = files.rename.bind(files), open = folder.getFileHandle.bind(folder);
  let source = '', injected = false, moves = 0;
  vi.spyOn(files, 'rename').mockImplementation(async (from, to, options) => {
    if (to === dest && options?.webViewGuard) source = from;
    await rename(from, to, options);
  });
  vi.spyOn(folder, 'getFileHandle').mockImplementation(async (name, options) => {
    if (!injected && dir + '/' + name === source) {
      injected = true;
      if (mode === 'source') await files.writeText(source, 'memo');
      if (mode === 'target' || fresh) await files.writeText(dest, 'user');
      if (mode === 'abort') token.abort();
      if (mode === 'new token') setCancelToken(new AbortController().signal);
      if (mode === 'lease lost') lost = true;
    }
    const handle = await open(name, options), move = handle.move!;
    handle.move = async (parent, to) => {
      if (to === 'book') moves++;
      await move(parent, to);
    };
    return handle;
  });
  const result = await sync('Download');
  clearCancelToken();
  await runtime.readyForSync();
  const ok = mode === 'unchanged';
  expect(injected).toBe(true);
  expect(moves).toBe(Number(ok));
  expect(result.downloaded).toBe(Number(ok));
  expect(writes).toEqual([]);
  const wanted = ok ? 'next' : mode === 'target' || fresh ? 'user' : 'book';
  expect(await files.readText(dest)).toBe(wanted);
  if (mode === 'source') expect(await files.readText(source)).toBe('memo');
  for (const worker of [runtime, await boot()]) {
    expect(new TextDecoder().decode(worker.sync.readFileSync(dest))).toBe(wanted);
  }
});

const recoveryCases = [
  'initial read', 'locked initial read', 'locked placeholder', 'locked source', 'replaced source', 'unreadable target',
  'replaced target', 'same time edit', 'new document', 'empty edit',
] as const;

it.each(recoveryCases.flatMap(mode => [false, true].map(encrypted => ({ encrypted, mode }))))(
  'recovers a failed WebView copy before bidirectional sync (encrypted $encrypted, $mode)', async ({ encrypted, mode }) => {
    const { root, active, dir, dest, folder, files, runtime, boot, codec, key, first, later, hash, objects,
      writes, offsets, sync, publish, winner, length } = await webViewAssets(encrypted);
    const uncertain = mode === 'initial read' || mode === 'locked initial read';
    const cancel = mode === 'locked placeholder' || mode === 'empty edit';
    const placeholder = uncertain || mode === 'locked placeholder';
    const edit = mode === 'empty edit' ? '' : mode === 'new document' ? 'user'
      : mode === 'replaced target' || mode === 'same time edit' ? 'memo' : null;
    const signal = new AbortController();
    setCancelToken(signal.signal);
    onTestFinished(clearCancelToken);
    let held: Awaited<ReturnType<typeof files.openFile>> | undefined;
    onTestFinished(async () => { await held?.close(); });
    let source = '', enabled = true, closes = 0, aborts = 0;
    const getFile = folder.getFileHandle.bind(folder);
    vi.spyOn(folder, 'getFileHandle').mockImplementation(async (name, opts) => {
      const handle = await getFile(name, opts), move = handle.move!, read = handle.getFile;
      handle.move = async (parent, to) => {
        if (!enabled || to !== 'book') return move(parent, to);
        source = dir + '/' + name;
        throw new DOMException('move unavailable', 'NotAllowedError');
      };
      handle.getFile = async () => {
        if (enabled && name === 'book' && opts?.create && (uncertain || mode === 'new document')) {
          if (mode === 'locked initial read') held = await files.openFile(dest, { mode: 'readWrite' });
          if (mode === 'new document') await files.writeText(dest, 'user');
          throw new DOMException('initial read failed', 'NotReadableError');
        }
        if (enabled && name === 'book' && closes && mode === 'unreadable target') throw new DOMException('read failed', 'NotReadableError');
        if (name === 'book' && mode === 'same time edit') return { ...await read(), lastModified: 1_700_000_000_000 };
        return read();
      };
      handle.createWritable = async () => {
        const chunks: Uint8Array[] = [];
        return {
          async write(data) {
            chunks.push(data.slice());
            if (cancel) signal.abort();
          },
          async close() {
            closes++;
            await files.writeBytes(dest, Buffer.concat(chunks));
            if (mode === 'locked source' || mode === 'same time edit') held = await files.openFile(source, { mode: 'readWrite' });
            if (mode === 'replaced source') await files.writeText(source, 'memo');
            if (mode === 'replaced target') await files.writeText(dest, 'memo');
          },
          async abort() { aborts++; held = await files.openFile(dest, { mode: 'readWrite' }); },
        };
      };
      return handle;
    });
    expect(await sync('Download')).toMatchObject({ downloaded: 0, download_failures: [key] });
    clearCancelToken();
    expect(closes).toBe(Number(!cancel && !uncertain && mode !== 'new document'));
    expect(aborts).toBe(Number(cancel));
    expect(writes).toEqual([]);
    if (cancel || mode === 'locked initial read' || mode === 'unreadable target') {
      for (let attempt = 0; attempt < 2; attempt++) await expect(runtime.readyForSync()).rejects.toThrow();
      if (held) {
        expect(await files.readText(dest)).toBe('');
        await expect(scanAssets(active, root, { mobile: true })).rejects.toThrow();
      }
    }
    enabled = false;
    await held?.close();
    held = undefined;
    if (uncertain) {
      await expect(runtime.readyForSync()).rejects.toThrow('已保留中断下载');
      const copies = (await files.readDir(dir)).filter(entry => entry.name.startsWith('book.conflict-'));
      expect(copies).toHaveLength(1);
      expect(await files.readText(copies[0]!.path)).toBe('');
    }
    if (mode === 'empty edit' || mode === 'same time edit') await files.writeText(dest, edit!);
    await runtime.readyForSync();
    if (placeholder) expect(await files.exists(dest)).toBe(false);
    else if (edit !== null) expect(await files.readText(dest)).toBe(edit);
    else await publish('next', 2n, later);

    // A peer edit must win in the same Worker, before any restart.
    const result = await sync('Bidirectional');
    expect(result).toMatchObject({ uploaded: Number(edit !== null), downloaded: Number(edit === null),
      download_failures: [], upload_failures: [] });
    expect(writes).toHaveLength(edit === null ? 0 : 2);
    expect(offsets).toEqual(edit !== null ? [0] : [0, placeholder ? length : 0]);
    const entry = await winner();
    const expected = edit ?? (placeholder ? 'book' : 'next');
    expect(entry.revision).toBe(placeholder ? 1n : 2n);
    expect(new TextDecoder().decode(await codec.decode(objects.get(entry.object_key!)!))).toBe(expected);
    expect(await files.readText(dest)).toBe(expected);
    if (mode === 'replaced source') expect(await files.readText(source)).toBe('memo');
    for (const worker of [runtime, await boot()]) {
      expect(new TextDecoder().decode(worker.sync.readFileSync(dest))).toBe(expected);
      const time = edit !== null ? (await files.stat(dest)).modifiedMs : Date.parse(placeholder ? first : later);
      expect(worker.sync.statBigSync(dest, hash(expected)).mtimeNs).toBe(BigInt(time) * 1_000_000n);
    }
  },
);

const publicationCases = [
  'normal', 'source', 'target', 'created', 'cancel', 'corrupt slice',
  'late source', 'late target', 'late cancel', 'placeholder', 'new file',
  'read once', 'edited after close', 'unreadable', 'source after close',
] as const;

it.each(publicationCases.flatMap(mode => [false, true].map(encrypted => ({ encrypted, mode }))))(
  'checks final WebView publication (encrypted $encrypted, $mode)', async ({ encrypted, mode }) => {
    const fresh = mode === 'created' || mode === 'placeholder' || mode === 'new file';
    const { dir, dest, folder, files, runtime, boot, codec, bytes, digest, part } = await webViewDownload(encrypted, fresh);
    const signal = new AbortController();
    setCancelToken(signal.signal);
    onTestFinished(clearCancelToken);
    const cancel = () => {
      signal.abort();
      setCancelToken(new AbortController().signal);
    };
    let source = '', moves = 0, opens = 0, closes = 0, aborts = 0, faults = 0;
    let active = true, copying = false;
    const originalTime = fresh ? 0 : (await files.stat(dest)).modifiedMs;
    const getFile = folder.getFileHandle.bind(folder);
    vi.spyOn(folder, 'getFileHandle').mockImplementation(async (name, options) => {
      const handle = await getFile(name, options);
      const move = handle.move!, read = handle.getFile;
      const path = dir + '/' + name;
      handle.move = async (parent, to) => {
        if (to !== 'book') return move(parent, to);
        moves++;
        copying = true;
        throw new DOMException('move unavailable', 'NotAllowedError');
      };
      handle.getFile = async () => {
        if (active && copying && path === source) {
          copying = false;
          if (mode === 'source') await files.writeText(source, 'memo');
          if (mode === 'target' || mode === 'created') await files.writeText(dest, 'new edit');
          if (mode === 'cancel') cancel();
          if (mode === 'corrupt slice') {
            const snapshot = await read();
            return { ...snapshot, slice: () => ({ arrayBuffer: async () => new TextEncoder().encode('memo').buffer }) };
          }
        }
        if (active && closes && path === dest && (mode === 'unreadable' ||
            (!faults && (mode === 'read once' || mode === 'edited after close')))) {
          faults++;
          if (mode === 'edited after close') await files.writeText(dest, 'memo');
          throw new DOMException(faults === 1 ? 'copy read failed' : 'still unreadable', 'NotReadableError');
        }
        // Preserve the timestamp too so metadata checks alone cannot detect this edit.
        if (mode === 'late target' && path === dest && !closes) return { ...await read(), lastModified: originalTime };
        return read();
      };
      handle.createWritable = async () => {
        opens++;
        const chunks: Uint8Array[] = [];
        return {
          async write(data) {
            chunks.push(data.slice());
            if (!active) return;
            if (mode === 'late source') await files.writeText(source, 'memo');
            if (mode === 'late target' || mode === 'placeholder') await files.writeText(dest, 'new edit');
            if (mode === 'late cancel') cancel();
          },
          async close() {
            await files.writeBytes(path, Buffer.concat(chunks));
            closes++;
            if (active && mode === 'source after close') await files.writeText(source, 'memo');
          },
          async abort() { aborts++; },
        };
      };
      return handle;
    });
    const offsets: number[] = [];
    const get: CloudStorage['getFileResumable'] = async (_key, path, start, _progress, verify) => {
      offsets.push(start);
      if (start < bytes.length) {
        const file = await openDownloadFile(path, start, verify);
        try { await file.write(bytes.subarray(start)); await file.sync(); } finally { await file.close(); }
      }
      return start;
    };
    const storage = {
      supportsManagedDownload: () => true, supportsResumableDownload: () => true,
      stat: async (key: string) => ({ key, size: bytes.length, lastModified: '' }), getFileResumable: get,
    } as CloudStorage;
    const download = () => downloadFileObject(storage, 'book', dest, encrypted ? null : digest, encrypted ? digest : null,
      codec, () => false, null, 'book', 4n, async path => {
        await saveConflictCopy(dest, 'device');
        source = path;
      });
    const success = mode === 'normal' || mode === 'read once' || mode === 'new file';
    const changedSource = mode === 'source' || mode === 'late source' || mode === 'source after close';
    const changedTarget = mode === 'target' || mode === 'late target' || mode === 'created' || mode === 'placeholder';
    const committed = success || mode === 'source after close' || mode === 'edited after close' || mode === 'unreadable';
    if (success) await download();
    else if (mode.includes('cancel')) await expect(download()).rejects.toThrow(/取消|cancel/);
    else if (mode === 'edited after close' || mode === 'unreadable') await expect(download()).rejects.toThrow('copy read failed');
    else await expect(download()).rejects.toThrow();
    expect(offsets).toEqual([0]);
    expect(moves).toBe(1);
    expect(closes).toBe(Number(committed));
    expect(opens).toBe(closes + aborts);
    if (mode.startsWith('late') || mode === 'placeholder') expect(aborts).toBe(1);
    if (mode === 'read once' || mode === 'edited after close') expect(faults).toBe(1);
    if (mode === 'unreadable') {
      expect(faults).toBeGreaterThan(1);
      expect(() => runtime.sync.readFileSync(dest)).toThrow();
      await expect(runtime.readyForSync()).rejects.toThrow();
      expect(closes).toBe(1);
    }
    active = false;
    await runtime.readyForSync();
    const text = (worker: typeof runtime, path: string) => new TextDecoder().decode(worker.sync.readFileSync(path));
    const first = mode === 'edited after close' ? 'memo' : committed ? 'book' : changedTarget ? 'new edit' : 'original';
    const expectedSource = source, resumable = !success && (encrypted || !changedSource);
    const entries = await files.readDir(dir);
    const copies = entries.filter(entry => entry.name.includes('.conflict-'));
    expect(copies).toHaveLength(fresh ? 0 : 1);
    for (const copy of copies) expect(await files.readText(copy.path)).toBe('original');
    expect(entries.filter(entry => entry.name.startsWith('.download-'))).toHaveLength(Number(resumable));
    expect(await files.readText(dest)).toBe(first);
    if (resumable) expect(await files.readBytes(part)).toEqual(new Uint8Array(bytes));
    if (changedSource) expect(await files.readText(expectedSource)).toBe('memo');
    else if (encrypted || success) expect(await files.exists(expectedSource)).toBe(false);
    for (const worker of [runtime, await boot()]) {
      expect(text(worker, dest)).toBe(first);
      if (changedSource) expect(text(worker, expectedSource)).toBe('memo');
      else if (encrypted || success) expect(worker.sync.existsSync(expectedSource)).toBe(false);
    }
    if (success) {
      expect(runtime.sync.statBigSync(dest).mtimeNs).toBe(BigInt((await files.stat(dest)).modifiedMs) * 1_000_000n);
      return;
    }
    setLocalRuntime(runtime.sync);
    setLocalFs(runtime.providerFiles);
    await download();
    expect(offsets).toEqual([0, resumable ? bytes.length : 0]);
    expect(moves).toBe(2);
    expect(closes).toBe(Number(committed) + 1);
    expect(await files.readText(dest)).toBe('book');
    expect(text(runtime, dest)).toBe('book');
    expect(text(await boot(), dest)).toBe('book');
    if (changedSource) expect(await files.readText(expectedSource)).toBe('memo');
    const after = await files.readDir(dir);
    expect(after.some(entry => entry.name.startsWith('.download-'))).toBe(false);
    if (changedTarget || mode === 'edited after close') {
      const backups = after.filter(entry => entry.name.includes('.conflict-'));
      expect(await Promise.all(backups.map(entry => files.readText(entry.path)))).toContain(first);
    }
  },
);

it.each([
  [false, 'same'], [false, 'edited'], [false, 'unreadable'],
  [false, 'abort'], [true, 'abort'],
  [true, 'source changed'], [true, 'cleanup changed'], [true, 'cleanup unreadable'],
  [false, 'source changed'], [false, 'cleanup changed'], [false, 'cleanup unreadable'],
  [false, 'target recheck'], [false, 'source recheck'], [false, 'cleanup'],
  [true, 'same'], [true, 'edited'], [true, 'unreadable'],
] as const)('checks the WebView copy after close fails to read back (encrypted %s, %s)', async (encrypted, mode) => {
  const { dir, dest, folder, files, boot, codec, bytes, digest, part } = await webViewDownload(encrypted);
  const affected = (name: string) => encrypted ? /^\.dsbk-pt-[^.]+\.tmp$/.test(name) : dir + '/' + name === part;
  const getFile = folder.getFileHandle.bind(folder);
  let output = '', commits = 0, faults = 0, active = true;
  let staged = '', targetReads = 0, removes = 0;
  const cleanup = mode.startsWith('cleanup');
  const changed = mode === 'source changed' || mode === 'cleanup changed';
  const keepSource = changed || mode === 'cleanup unreadable';
  const remove = folder.removeEntry.bind(folder);
  vi.spyOn(folder, 'removeEntry').mockImplementation(async (name, options) => {
    if (active && commits === 1 && name === staged && ++removes === 1 && cleanup) {
      if (mode === 'cleanup changed') await files.writeText(dir + '/' + staged, 'memo');
      faults++;
      throw new DOMException('copy read failed', 'NotReadableError');
    }
    return remove(name, options);
  });
  vi.spyOn(folder, 'getFileHandle').mockImplementation(async (name, options) => {
    const handle = await getFile(name, options);
    const move = handle.move!, read = handle.getFile;
    handle.move = async (parent, to) => {
      if (affected(to)) {
        staged = name;
        throw new DOMException('move unavailable', 'NotAllowedError');
      }
      await move(parent, to);
    };
    handle.createWritable = async () => {
      const chunks: Uint8Array[] = [];
      return {
        async write(data) { chunks.push(data.slice()); },
        async close() {
          output = dir + '/' + name;
          await files.writeBytes(output, Buffer.concat(chunks));
          commits++;
          if (mode === 'source changed') await files.writeText(dir + '/' + staged, 'memo');
        },
        async abort() {},
      };
    };
    handle.getFile = async () => {
      const target = dir + '/' + name === output;
      const fail = mode === 'target recheck' ? target && ++targetReads === 2
        : mode === 'source recheck' ? name === staged
          : mode === 'cleanup unreadable' ? removes > 0 && name === staged
            : !cleanup && mode !== 'source changed' && target;
      if (active && commits && fail && (!faults || mode === 'unreadable' || mode === 'cleanup unreadable')) {
        faults++;
        if (mode === 'abort') throw new DOMException('copy read failed', 'AbortError');
        if (mode === 'edited') await files.writeText(output, 'memo');
        throw new DOMException(faults === 1 ? 'copy read failed' : 'still unreadable', 'NotReadableError');
      }
      return read();
    };
    return handle;
  });
  const get: CloudStorage['getFile'] = async (_key, path, _expected, _progress, verify) => {
    const file = await openDownloadFile(path, 0, verify);
    try { await file.write(bytes); await file.sync(); } finally { await file.close(); }
    return digest;
  };
  const storage = { supportsManagedDownload: () => true, supportsResumableDownload: () => false, getFile: get } as CloudStorage;
  const publish = vi.fn();
  await expect(downloadFileObject(storage, 'book', dest, encrypted ? null : digest, encrypted ? digest : null,
    codec, () => false, null, 'book', 4n, publish)).rejects.toThrow(
      mode === 'source changed' ? 'File changed after it was opened' : 'copy read failed',
    );
  active = false;
  expect(commits).toBe(1);
  if (mode !== 'source changed') expect(faults).toBeGreaterThanOrEqual(1);
  if (keepSource) {
    expect(removes).toBe(Number(cleanup));
    expect(await files.readText(dir + '/' + staged)).toBe(changed ? 'memo' : 'book');
  }
  expect(publish).not.toHaveBeenCalled();
  const next = await boot();
  expect(await files.readText(dest)).toBe('original');
  expect(new TextDecoder().decode(next.sync.readFileSync(dest))).toBe('original');
  const kept = !encrypted || mode === 'edited' || mode === 'unreadable';
  expect(await files.exists(output)).toBe(kept);
  expect(next.sync.existsSync(output)).toBe(kept);
  if (kept) {
    const expected = mode === 'edited' ? 'memo' : 'book';
    expect(await files.readText(output)).toBe(expected);
    expect(new TextDecoder().decode(next.sync.readFileSync(output))).toBe(expected);
  }
  const entries = await files.readDir(dir);
  const resumable = encrypted || (mode !== 'edited' && mode !== 'unreadable');
  expect(entries.filter(entry => entry.name.startsWith('.download-'))).toHaveLength(resumable ? 1 : 0);
  expect(entries.filter(entry => entry.name.endsWith('.tmp')).map(entry => dir + '/' + entry.name))
    .toEqual(keepSource ? [dir + '/' + staged] : encrypted && kept ? [output] : []);
  const retry = await reserveDownloadPart(dest, part, 'book', digest);
  expect(retry.path === part).toBe(resumable);
  expect((await retry.check()).size).toBe(resumable ? bytes.length : 0);
  if (resumable) expect(await files.readBytes(part)).toEqual(new Uint8Array(bytes));
  await retry.remove();
  if (keepSource) expect(await files.readText(dir + '/' + staged)).toBe(changed ? 'memo' : 'book');
  if (mode === 'edited' || mode === 'unreadable') expect(await files.readText(output)).toBe(mode === 'edited' ? 'memo' : 'book');
});

it.each(['stat', 'openRead'])('recovers a persisted download after a single %s error and a Worker restart', async fault => {
  const { files, runtime, root, oldPath } = await initialized();
  const provider = localFs(), hash = createHash('sha256').update('book').digest('hex');
  const reserve = () => reserveDownloadPart(oldPath, contentKeyedPartPath(oldPath, hash), 'book', hash);
  setLocalFs(runtime.providerFiles);
  try {
    const part = await reserve();
    const file = await openDownloadFile(part.path, 0, part.verify);
    await file.write(Buffer.from('book'));
    const write = files.writeAtomic.bind(files);
    const error = Object.assign(new Error('read failed'), { code: 'EIO' });
    if (fault === 'stat') {
      vi.spyOn(files, 'writeAtomic').mockImplementationOnce(async (...args) => {
        await write(...args);
        vi.spyOn(files, 'stat').mockRejectedValueOnce(error);
      });
      await expect(file.sync()).rejects.toThrow('read failed');
    }
    await file.close();
    if (fault === 'openRead') vi.spyOn(files, 'openRead').mockRejectedValueOnce(error);
    await part.pause();
    const next = new MobileLocalRuntime(root, () => files).views();
    await next.readyForSync();
    setLocalFs(next.providerFiles);
    const resumed = await reserve();
    expect(resumed.path).toBe(part.path);
    expect((await resumed.check()).size).toBe(4);
    expect(await files.readText(part.path)).toBe('book');
    await resumed.remove();
    expect(await files.readText(oldPath)).toBe('original');
  } finally { setLocalFs(provider); }
});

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

import { nodeLocalFs, writeDownload } from './local-runtime-fixture.ts';
import { contentKeyedPartPath, type CloudStorage, type VerifyDownloadReservation } from '../../sync-providers/api.ts';
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdtemp, open, readdir, readFile, rename, writeFile, stat, rm, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { createBackupCrypto } from '../../../platform/secrets/backup-crypto.ts';
import { fs } from '../src/local-runtime.ts';
import { shouldStopRetry } from '../src/remote-retry.ts';
import { saveConflictCopy } from '../src/workspace-sync.ts';
import { createPayloadCodec } from '../src/payload.ts';
import { encryptUploadObject, prepareFileUpload, downloadFileObject, putFileAndVerifySize, ensureFileUploadEncryptionPolicy } from '../src/file-transfer.ts';

const dirs: string[] = [];
async function directory() { const dir = await mkdtemp(join(tmpdir(), 'sync-file-')); dirs.push(dir); return dir; }
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
const real = createBackupCrypto();
const createCipher = vi.fn((password: string) => real.createFileCipherSession(password, { mCost: 8, tCost: 1, pCost: 1 }));
const backup = { ...real, createFileCipherSession: createCipher };
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

it.each([true, false])('publishes only the scanned bytes even if a same-length edit happens before or during upload (encrypted %s)', async encrypted => {
  const codec = await createPayloadCodec(backup, encrypted ? 'test-password' : null);
  const dir = await directory();
  const source = join(dir, 'notes.bin');
  const scanned = Buffer.from('version-one');
  const edited = Buffer.from('version-two');
  try {
    await writeFile(source, edited);
    await expect(prepareFileUpload(source, hash(scanned), BigInt(scanned.length), codec)).rejects.toThrow('扫描后已变化');
    await writeFile(source, scanned);
    const ready = await prepareFileUpload(source, hash(scanned), BigInt(scanned.length), codec);
    try {
      await writeFile(source, edited);
      expect(ready.sha256).toBe(hash(await readFile(ready.path)));
      const restored = join(dir, 'received');
      if (encrypted) await (await codec.fileCipher())!.decryptFile(ready.path, restored);
      expect(await readFile(encrypted ? restored : ready.path)).toEqual(scanned);
    } finally { await ready.dispose(); }
    await expect(stat(ready.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(source)).toEqual(edited);
  } finally { codec.dispose(); }
});

it('encrypted_file_upload_reuses_session_and_preserves_payload', async () => {
  createCipher.mockClear();
  const codec = await createPayloadCodec(backup, 'test-password');
  const clone = codec;
  const cipher = await codec.fileCipher();
  expect(await clone.fileCipher()).toBe(cipher);
  const dir = await directory(); const source = join(dir, 'input.bin');
  const plain = Buffer.from('streamed file 数据\n'.repeat(1024)); await writeFile(source, plain);
  const encrypted = await encryptUploadObject(source, clone);
  try {
    expect(encrypted).not.toBeNull();
    expect((await stat(encrypted!.path, { bigint: true })).size).toBe(encrypted!.size);
    expect(hash(await readFile(encrypted!.path))).toBe(encrypted!.sha256);
    const restored = join(dir, 'restored.bin');
    await cipher!.decryptFile(encrypted!.path, restored);
    expect(await readFile(restored)).toEqual(plain);
    expect(createCipher).toHaveBeenCalledTimes(1);
  } finally { await encrypted?.dispose(); codec.dispose(); }
  await expect(stat(encrypted!.path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('encrypted download verifies ciphertext and plaintext before replacing the existing target', async () => {
  const sender = await createPayloadCodec(backup, 'password');
  const receiver = await createPayloadCodec(backup, 'password');
  const dir = await directory(); const source = join(dir, 'input'); const target = join(dir, 'target');
  const plain = Buffer.from('file payload'); await writeFile(source, plain); await writeFile(target, 'old');
  const encrypted = (await encryptUploadObject(source, sender))!;
  const bytes = await readFile(encrypted.path);
  const collision = contentKeyedPartPath(target, encrypted.sha256);
  await writeFile(collision, 'local note');
  const getFile = vi.fn(async (_key: string, dest: string, expected?: string | null) => {
    expect(expected).toBe(encrypted.sha256); await writeFile(dest, bytes); return hash(bytes);
  });
  const storage = { supportsResumableDownload: () => false, getFile } as unknown as CloudStorage;
  try {
    await expect(downloadFileObject(storage, 'key', target, 'incorrect', encrypted.sha256, receiver, () => false, null, '附件'))
      .rejects.toThrow('附件 解密后明文哈希不匹配');
    expect(await readFile(target, 'utf8')).toBe('old');
    await downloadFileObject(storage, 'key', target, hash(plain), encrypted.sha256, receiver, () => false, null, '附件');
    expect(await readFile(target)).toEqual(plain);
    expect(await readFile(collision, 'utf8')).toBe('local note');
    await expect(stat(getFile.mock.calls.at(-1)![1])).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await encrypted.dispose(); sender.dispose(); receiver.dispose(); }
});

it.each(['partial', 'replaced', 'edited'])('only reclaims the decrypted prefix accepted before disk exhaustion (%s)', async mode => {
  const dir = await directory(), dest = join(dir, 'book'), source = join(dir, 'source');
  const codec = await createPayloadCodec(backup, 'password');
  const data = Buffer.from('chapter one'), prefix = data.subarray(0, 4);
  await writeFile(source, data);
  await writeFile(dest, 'old');
  const encrypted = (await encryptUploadObject(source, codec))!;
  const body = await readFile(encrypted.path);
  const storage = {
    supportsResumableDownload: () => false,
    async getFile(_key: string, path: string) { await writeFile(path, body); return encrypted.sha256; },
  } as unknown as CloudStorage;
  const download = () => downloadFileObject(storage, 'book', dest, hash(data), encrypted.sha256, codec, () => false, null, 'book');
  const probe = await open(source, 'r');
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const write = prototype.write;
  let path = '', failure = false;
  const spy = vi.spyOn(prototype, 'write').mockImplementation(async function (this: FileHandle, ...args: unknown[]) {
    const bytes = args[0] as Uint8Array;
    if (!data.equals(bytes)) return Reflect.apply(write, this, args);
    if (!args[1]) return Reflect.apply(write, this, [bytes, 0, prefix.length, null]);
    path = join(dir, (await readdir(dir)).find(name => name.startsWith('.dsbk-pt-'))!);
    expect(await readFile(path)).toEqual(prefix);
    if (mode === 'edited') await writeFile(path, 'memo');
    if (mode === 'replaced') {
      // Even the same bytes in a different file are not our prefix.
      await writeFile(join(dir, 'note'), prefix);
      await rename(join(dir, 'note'), path);
    }
    failure = true;
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC', errno: -28 });
  });
  try {
    try { await expect(download()).rejects.toThrow('写入解密输出失败'); }
    finally { spy.mockRestore(); }
    expect(failure).toBe(true);
    expect(await readFile(dest, 'utf8')).toBe('old');
    await download();
    expect(await readFile(dest)).toEqual(data);
    if (mode === 'partial') await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    else expect(await readFile(path)).toEqual(mode === 'edited' ? Buffer.from('memo') : prefix);
    expect(await readdir(dir)).toHaveLength(mode === 'partial' ? 2 : 3);
  } finally { await encrypted.dispose(); codec.dispose(); }
});

it.each([
  ['writer', 'original'], ['writer', 'replaced'], ['writer', 'edited'],
  ['timestamp', 'original'], ['timestamp', 'replaced'], ['timestamp', 'edited'],
])('only reclaims its own decrypted bytes after a failed %s stat (%s)', async (stage, mode) => {
  const dir = await directory(), dest = join(dir, 'book'), data = Buffer.from('chapter');
  const codec = await createPayloadCodec(backup, 'password');
  const body = await codec.encode(data), checksum = hash(body), part = contentKeyedPartPath(dest, checksum);
  const sourceTime = '2025-03-03T00:00:00Z', edited = Buffer.from('another');
  await writeFile(dest, 'old');
  const storage = {
    supportsResumableDownload: () => false,
    async getFile(_key: string, path: string) { await writeFile(path, body); return checksum; },
  } as unknown as CloudStorage;
  const before = vi.fn();
  const download = () => downloadFileObject(storage, 'book', dest, hash(data), checksum, codec,
    () => false, null, 'book', BigInt(data.length), before, sourceTime);
  let plain = '';
  function fail(path: string) {
    plain = path;
    expect(readFileSync(path)).toEqual(data);
    if (mode === 'edited') writeFileSync(path, edited);
    if (mode === 'replaced') {
      writeFileSync(join(dir, 'note'), data);
      renameSync(join(dir, 'note'), path);
    }
    throw Object.assign(new Error('stat failed'), { code: 'EIO' });
  }
  const probe = await open(dest, 'r');
  const prototype = Object.getPrototypeOf(probe);
  const handleStat: (...args: unknown[]) => ReturnType<FileHandle['stat']> = prototype.stat;
  await probe.close();
  const pathStat = fs.statBigSync;
  const spy = stage === 'writer'
    ? vi.spyOn(prototype, 'stat').mockImplementation(async function (this: FileHandle, ...args: unknown[]) {
      const info = await Reflect.apply(handleStat, this, args);
      if (!plain && info.size === BigInt(data.length)) {
        const name = (await readdir(dir)).find(name => name.startsWith('.dsbk-pt-'));
        if (name && (await stat(join(dir, name), { bigint: true })).ino === info.ino) fail(join(dir, name));
      }
      return info;
    })
    : vi.spyOn(fs, 'statBigSync').mockImplementation(path => {
      const info = pathStat(path);
      if (!plain && typeof path === 'string' && basename(path).startsWith('.dsbk-pt-') &&
          info.mtimeNs === BigInt(Date.parse(sourceTime)) * 1_000_000n) fail(path);
      return info;
    });
  try {
    try { await expect(download()).rejects.toThrow('stat failed'); }
    finally { spy.mockRestore(); }
    expect(plain).not.toBe('');
    expect(before).not.toHaveBeenCalled();
    expect(await readFile(dest, 'utf8')).toBe('old');
    expect(await readFile(part)).toEqual(body);
    expect((await readdir(dir)).filter(name => name.startsWith('.download-'))).toHaveLength(1);
    if (mode === 'original') await expect(stat(plain)).rejects.toMatchObject({ code: 'ENOENT' });
    else expect(await readFile(plain)).toEqual(mode === 'edited' ? edited : data);
    await download();
    expect(await readFile(dest)).toEqual(data);
    expect((await stat(dest)).mtimeMs).toBe(Date.parse(sourceTime));
    expect(await readdir(dir)).toHaveLength(mode === 'original' ? 1 : 2);
  } finally { codec.dispose(); }
});

it.each([false, true].flatMap(encrypted =>
  ['original', 'edited', 'replaced', 'before open', 'edited after stamp'].map(mode => [encrypted, mode] as const),
))('keeps ownership while setting the source time (encrypted %s, %s)', async (encrypted, mode) => {
  const dir = await directory(), dest = join(dir, 'book'), data = Buffer.from('chapter');
  const codec = await createPayloadCodec(backup, encrypted ? 'password' : null);
  const body = await codec.encode(data), checksum = hash(body), part = contentKeyedPartPath(dest, checksum);
  const sourceTime = '2025-03-03T00:00:00Z', edited = Buffer.from('another');
  await writeFile(dest, 'old');
  const storage = {
    supportsResumableDownload: () => false,
    async getFile(_key: string, path: string) { await writeFile(path, body); return checksum; },
  } as unknown as CloudStorage;
  const before = vi.fn();
  const download = () => downloadFileObject(storage, 'book', dest, hash(data), encrypted ? checksum : null,
    codec, () => false, null, 'book', BigInt(data.length), before, sourceTime);
  const native = createRequire(import.meta.url)('node:fs') as Record<string, (...args: unknown[]) => unknown>;
  const read = native.fstatSync!, stamp = native.futimesSync!;
  const setTime = fs.setModifiedTime!;
  let file = '', stamped: unknown, failed = false;
  const replace = (bytes: Buffer) => {
    writeFileSync(join(dir, 'edit'), bytes);
    renameSync(join(dir, 'edit'), file);
  };
  fs.setModifiedTime = async (path, ...args) => {
    file = path;
    if (mode === 'before open') replace(edited);
    return setTime(path, ...args);
  };
  native.futimesSync = (...args) => {
    const result = stamp(...args);
    stamped = args[0];
    return result;
  };
  native.fstatSync = (...args) => {
    if (!failed && stamped !== undefined && stamped === args[0]) {
      failed = true;
      if (mode === 'edited') writeFileSync(file, edited);
      if (mode === 'replaced') replace(data);
      if (mode === 'edited after stamp') {
        writeFileSync(file, edited);
        return read(...args);
      }
      throw Object.assign(new Error('read after timestamp'), { code: 'EIO' });
    }
    return read(...args);
  };
  syncBuiltinESMExports();
  try {
    try { await expect(download()).rejects.toThrow(mode === 'before open' || mode === 'edited after stamp' ? /变化|替换/ : /read after timestamp/); }
    finally {
      native.fstatSync = read;
      native.futimesSync = stamp;
      syncBuiltinESMExports();
      fs.setModifiedTime = setTime;
    }
    expect(failed).toBe(mode !== 'before open');
    expect(before).not.toHaveBeenCalled();
    expect(await readFile(dest, 'utf8')).toBe('old');
    if (encrypted || mode === 'original') {
      expect(await readFile(part)).toEqual(Buffer.from(body));
      expect((await readdir(dir)).filter(name => name.startsWith('.download-'))).toHaveLength(1);
    }
    if (mode === 'original' && encrypted) await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    if (mode !== 'original') expect(await readFile(file)).toEqual(mode === 'replaced' ? data : edited);
    await download();
    expect(await readFile(dest)).toEqual(data);
    expect((await stat(dest)).mtimeMs).toBe(Date.parse(sourceTime));
    if (mode === 'original') expect(await readdir(dir)).toEqual(['book']);
    else expect(await readFile(file)).toEqual(mode === 'replaced' ? data : edited);
  } finally { codec.dispose(); }
});

it.each(['busy', 'replaced', 'edited', 'persistent'])('rechecks cancelled output before retrying a busy removal (%s)', async mode => {
  const dir = await directory(), dest = join(dir, 'book'), data = Buffer.from('chapter');
  const codec = await createPayloadCodec(backup, 'password');
  const body = await codec.encode(data), checksum = hash(body), part = contentKeyedPartPath(dest, checksum);
  await writeFile(dest, 'old');
  const storage = {
    supportsResumableDownload: () => false,
    async getFile(_key: string, path: string) { await writeFile(path, body); return checksum; },
  } as unknown as CloudStorage;
  const remove = fs.rm;
  let calls = 0, plain = '', cancelled = false;
  const download = () => downloadFileObject(storage, 'book', dest, hash(data), checksum, codec,
    () => cancelled, null, 'book', BigInt(data.length), path => { plain = path; cancelled = true; });
  const spy = vi.spyOn(fs, 'rm').mockImplementation(async (path, options, revision) => {
    if (path !== plain || (++calls > 1 && mode !== 'persistent')) return remove(path, options, revision);
    if (mode === 'replaced') {
      await writeFile(join(dir, 'edit'), data);
      await rename(join(dir, 'edit'), plain);
    }
    if (mode === 'edited') await writeFile(plain, 'another');
    throw Object.assign(new Error('busy file'), { code: 'EBUSY' });
  });
  try {
    try { await expect(download()).rejects.toThrow('cancel'); }
    finally { spy.mockRestore(); }
    expect(calls).toBe(mode === 'busy' || mode === 'persistent' ? 2 : 1);
    expect(await readFile(dest, 'utf8')).toBe('old');
    expect(await readFile(part)).toEqual(body);
    if (mode === 'busy') await expect(stat(plain)).rejects.toMatchObject({ code: 'ENOENT' });
    else expect(await readFile(plain, 'utf8')).toBe(mode === 'edited' ? 'another' : 'chapter');
    await downloadFileObject(storage, 'book', dest, hash(data), checksum, codec, () => false, null, 'book');
    expect(await readFile(dest)).toEqual(data);
    if (mode !== 'busy') expect(await readFile(plain, 'utf8')).toBe(mode === 'edited' ? 'another' : 'chapter');
  } finally { codec.dispose(); }
});

it.each(['published', 'cancelled'])('rechecks the original download after a transient cleanup read error (%s)', async mode => {
  const dir = await directory(), dest = join(dir, 'book'), data = Buffer.from('chapter');
  const encrypted = mode === 'published';
  const codec = await createPayloadCodec(backup, encrypted ? 'password' : null);
  const body = await codec.encode(data), checksum = hash(body), part = contentKeyedPartPath(dest, checksum);
  await writeFile(dest, 'old');
  const storage = {
    supportsResumableDownload: () => false,
    async getFile(_key: string, path: string) { await writeFile(path, body); return checksum; },
  } as unknown as CloudStorage;
  let ready = false, armed = false, failed = false;
  const lstat = fs.lstatSync;
  const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(path => {
    if (armed && path === part && !failed) {
      failed = true;
      throw Object.assign(new Error('read failed'), { code: 'EIO' });
    }
    return lstat(path);
  });
  const download = () => downloadFileObject(storage, 'book', dest, hash(data), encrypted ? checksum : null, codec,
    () => { armed = ready; return armed && !encrypted; }, null, 'book', BigInt(data.length), () => { ready = true; });
  try {
    if (encrypted) await download();
    else {
      await expect(download()).rejects.toThrow('cancel');
      expect(await readFile(dest, 'utf8')).toBe('old');
      expect(await readFile(part)).toEqual(data);
      expect((await readdir(dir)).filter(name => name.startsWith('.download-'))).toHaveLength(1);
      await downloadFileObject(storage, 'book', dest, checksum, null, codec, () => false, null, 'book');
    }
    expect(failed).toBe(true);
    expect(await readFile(dest)).toEqual(data);
    expect(await readdir(dir)).toEqual(['book']);
  } finally { spy.mockRestore(); codec.dispose(); }
});

it.each([false, true])('isolates older providers from the reserved sibling (resumable %s)', async resumable => {
  const dir = await directory(), dest = join(dir, 'lesson');
  const data = Buffer.from('verified payload'), checksum = hash(data);
  const reserved = contentKeyedPartPath(dest, checksum);
  const starts: number[] = [];
  let scratch = '';
  const storage = {
    supportsResumableDownload: () => resumable,
    stat: async () => ({ size: data.length }),
    getFile: async (_key: string, path: string) => {
      scratch = path;
      await rm(path, { force: true });
      await writeFile(path, data);
      return checksum;
    },
    getFileResumable: async (_key: string, path: string, start: number) => {
      scratch = path;
      starts.push(start);
      await writeFile(path, data.subarray(start, start ? undefined : 3), { flag: 'a' });
      if (!start) throw new Error('offline');
      return start;
    },
  } as unknown as CloudStorage;
  const codec = await createPayloadCodec(undefined, null);
  try {
    await downloadFileObject(storage, 'book', dest, checksum, null, codec, () => false, null, 'file', BigInt(data.length));
    expect(starts).toEqual(resumable ? [0, 3] : []);
    expect(scratch).not.toBe(reserved);
    await expect(stat(scratch)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(dest)).toEqual(data);
    expect(await readdir(dir)).toEqual(['lesson']);
  } finally { codec.dispose(); }
});

it.each([false, true])('preserves a legacy download replaced before the digest arrives (cancel %s)', async cancel => {
  const dir = await directory(), dest = join(dir, 'lesson'), note = join(dir, 'note');
  await writeFile(dest, 'old');
  await writeFile(note, 'memo');
  const original = await stat(note);
  let scratch = '';
  const storage = {
    supportsResumableDownload: () => false,
    async getFile(_key: string, path: string) {
      scratch = path;
      dirs.push(dirname(path));
      await writeFile(path, 'book');
      await rename(note, path);
      return hash(Buffer.from('book'));
    },
  } as unknown as CloudStorage;
  const codec = await createPayloadCodec(undefined, null);
  try {
    await expect(downloadFileObject(storage, 'book', dest, null, null, codec, () => cancel && !!scratch, null, 'file'))
      .rejects.toThrow(cancel ? /cancel/ : /校验和/);
    expect(await readFile(dest, 'utf8')).toBe('old');
    expect(await readFile(scratch, 'utf8')).toBe('memo');
    expect((await stat(scratch)).ino).toBe(original.ino);
  } finally { codec.dispose(); }
});

it.each([false, true])('leaves unowned current and stale names intact (checksum known %s)', async known => {
  const dir = await directory(), dest = join(dir, 'unit.3.pdf');
  const data = Buffer.from('verified payload'), checksum = known ? hash(data) : null;
  const current = contentKeyedPartPath(dest, checksum ?? 'unknown');
  const stale = join(dir, '.unit.3.pdf.deadbeef.ds-dl.part');
  const notes = [current, stale];
  for (const path of notes) await writeFile(path, 'memo');
  const before = await Promise.all(notes.map(path => stat(path, { bigint: true })));
  await writeFile(dest, 'previous');
  const offsets: number[] = [];
  let interrupted = true;
  const storage = {
    supportsManagedDownload: () => true,
    supportsResumableDownload: () => true,
    stat: async () => ({ size: data.length }),
    getFileResumable: async (_key: string, path: string, from: number, _progress: unknown, verify: VerifyDownloadReservation) => {
      offsets.push(from);
      await writeDownload(path, data.subarray(from, interrupted ? from + 2 : undefined), verify, from);
      if (interrupted) throw new Error('offline');
      return from;
    },
  } as unknown as CloudStorage;
  const codec = await createPayloadCodec(undefined, null);
  const verify = vi.fn(async (path: string) => {
    expect(await readFile(dest, 'utf8')).toBe('previous');
    expect(await readFile(path)).toEqual(data);
  });
  const download = (key: string) => downloadFileObject(storage, key, dest, checksum, null, codec, () => false, null, 'file', BigInt(data.length), verify);
  try {
    await expect(download('first')).rejects.toThrow('offline');
    expect(offsets).toEqual([0, 2, 4]);
    expect(verify).not.toHaveBeenCalled();
    interrupted = false;
    await download(known ? 'first' : 'second');
    expect(offsets).toEqual([0, 2, 4, known ? 6 : 0]);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(await readFile(dest)).toEqual(data);
    for (const [i, path] of notes.entries()) {
      const { ino, size, mtimeNs } = before[i]!;
      expect(await stat(path, { bigint: true })).toMatchObject({ ino, size, mtimeNs });
      expect(await readFile(path, 'utf8')).toBe('memo');
    }
    expect((await readdir(dir)).sort()).toEqual([dest, ...notes].map(path => basename(path)).sort());
  } finally { codec.dispose(); }
});

it('preserves a changed prefix even if it has the recorded length and the transfer is cancelled', async () => {
  const dir = await directory(), dest = join(dir, 'picture');
  const data = Buffer.from('remote contents'), checksum = hash(data);
  const part = contentKeyedPartPath(dest, checksum);
  await writeFile(dest, 'previous');
  let cancelled = false, offline = true;
  const offsets: number[] = [];
  const storage = {
    supportsManagedDownload: () => true,
    supportsResumableDownload: () => true,
    stat: async () => ({ size: data.length }),
    getFileResumable: async (_key: string, path: string, from: number, _progress: unknown, verify: VerifyDownloadReservation) => {
      offsets.push(from);
      if (offline) {
        await writeDownload(path, data.subarray(0, 4), verify);
        cancelled = true;
        throw new Error('offline');
      }
      await writeDownload(path, data.subarray(from), verify, from);
      return from;
    },
  } as unknown as CloudStorage;
  const codec = await createPayloadCodec(undefined, null);
  const download = (before?: () => void) => downloadFileObject(storage, 'object', dest, checksum, null, codec,
    () => cancelled, null, 'file', BigInt(data.length), before);
  try {
    await expect(download()).rejects.toThrow('cancel');
    expect(offsets).toEqual([0]);
    expect(await readFile(part)).toEqual(data.subarray(0, 4));
    await writeFile(part, 'note');
    offline = false;
    cancelled = false;
    await expect(download(() => { cancelled = true; })).rejects.toThrow('cancel');
    expect(offsets).toEqual([0, 0]);
    expect(await readFile(dest, 'utf8')).toBe('previous');
    cancelled = false;
    await download();
    expect(offsets).toEqual([0, 0, data.length]);
    expect(await readFile(part, 'utf8')).toBe('note');
    expect(await readFile(dest)).toEqual(data);
  } finally { codec.dispose(); }
});

it.each(['existing', 'missing', 'removed', 'during copy', 'encrypted'])('keeps a destination changed after conflict inspection (%s)', async mode => {
  const dir = await directory(), dest = join(dir, 'lesson'), data = Buffer.from('remote');
  const encrypted = mode === 'encrypted';
  const codec = await createPayloadCodec(backup, encrypted ? 'password' : null);
  const body = await codec.encode(data), checksum = hash(body), part = contentKeyedPartPath(dest, checksum);
  if (mode !== 'missing') await writeFile(dest, 'draft A');
  const storage = {
    supportsResumableDownload: () => false,
    async getFile(_key: string, path: string) { await writeFile(path, body); return checksum; },
  } as unknown as CloudStorage;
  let ready = false, changed = false;
  const edit = async () => {
    changed = true;
    if (mode === 'removed') return rm(dest);
    await writeFile(join(dir, 'edit'), 'draft B');
    await rename(join(dir, 'edit'), dest);
  };
  const lstat = nodeLocalFs.lstat;
  const spy = vi.spyOn(nodeLocalFs, 'lstat').mockImplementation(async path => {
    const result = await lstat(path);
    if (ready && !changed && path === part) await edit();
    return result;
  });
  const download = (before?: () => Promise<void>) => downloadFileObject(storage, 'lesson', dest,
    hash(data), encrypted ? checksum : null, codec, () => false, null, 'lesson', BigInt(data.length), before);
  try {
    await expect(download(async () => {
      await saveConflictCopy(dest, 'device');
      ready = true;
      if (encrypted || mode === 'during copy') await edit();
    })).rejects.toThrow('目标');
    expect(changed).toBe(true);
    if (mode === 'removed') await expect(stat(dest)).rejects.toMatchObject({ code: 'ENOENT' });
    else expect(await readFile(dest, 'utf8')).toBe('draft B');
    const names = await readdir(dir), copies = names.filter(name => name.includes('.conflict-'));
    expect(copies).toHaveLength(mode === 'missing' ? 0 : 1);
    if (copies.length) expect(await readFile(join(dir, copies[0]!), 'utf8')).toBe('draft A');
    expect(await readFile(part)).toEqual(Buffer.from(body));
    expect(names.filter(name => name.startsWith('.download-'))).toHaveLength(1);
    expect(names.some(name => name.startsWith('.dsbk-pt-'))).toBe(false);
    await download();
    expect(await readFile(dest)).toEqual(data);
    expect((await readdir(dir)).sort()).toEqual(['lesson', ...copies].sort());
  } finally { spy.mockRestore(); codec.dispose(); }
});

it('does not publish a checkpoint replaced during the final conflict check', async () => {
  const dir = await directory(), dest = join(dir, 'lesson');
  const data = Buffer.from('verified payload'), checksum = hash(data);
  await writeFile(dest, 'previous');
  const storage = {
    supportsManagedDownload: () => true,
    supportsResumableDownload: () => true,
    stat: async () => ({ size: data.length }),
    getFileResumable: async (_key: string, path: string, from: number, _progress: unknown, verify: VerifyDownloadReservation) => {
      await writeDownload(path, data, verify, from);
      return from;
    },
  } as unknown as CloudStorage;
  const codec = await createPayloadCodec(undefined, null);
  const replace = async (path: string) => {
    expect(await readFile(path)).toEqual(data);
    await rm(path);
    await writeFile(path, 'unrelated bytes!');
  };
  try {
    await expect(downloadFileObject(storage, 'object', dest, checksum, null, codec,
      () => false, null, 'file', BigInt(data.length), replace)).rejects.toThrow();
    expect(await readFile(dest, 'utf8')).toBe('previous');
    expect(await readFile(contentKeyedPartPath(dest, checksum), 'utf8')).toBe('unrelated bytes!');
  } finally { codec.dispose(); }
});

it('rejects an invalid resumed checksum without consuming an oversized legacy file or the destination', async () => {
  const dir = await directory(), dest = join(dir, 'chapter');
  const checksum = hash(Buffer.from('good')), collision = contentKeyedPartPath(dest, checksum);
  await writeFile(dest, 'published');
  await writeFile(collision, 'legacy data');
  const verify = vi.fn();
  const storage = {
    supportsManagedDownload: () => true,
    supportsResumableDownload: () => true,
    stat: async () => ({ size: 4 }),
    getFileResumable: async (_key: string, path: string, from: number, _progress: unknown, verify: VerifyDownloadReservation) => {
      expect(from).toBe(0);
      await writeDownload(path, 'oops', verify);
      return from;
    },
  } as unknown as CloudStorage;
  const codec = await createPayloadCodec(undefined, null);
  try {
    await expect(downloadFileObject(storage, 'object', dest, checksum, null, codec, () => false, null, 'file', 4n, verify))
      .rejects.toThrow('校验和不匹配');
    expect(verify).not.toHaveBeenCalled();
    expect(await readFile(dest, 'utf8')).toBe('published');
    expect(await readFile(collision, 'utf8')).toBe('legacy data');
    expect(await readdir(dir)).toHaveLength(2);
  } finally { codec.dispose(); }
});

it('rejects encrypted files without a password and legacy plaintext when encryption is enabled', async () => {
  const plain = await createPayloadCodec(undefined, null); const encrypted = await createPayloadCodec(backup, 'pw');
  const dir = await directory(); const dest = join(dir, 'target');
  const storage = { getFile: vi.fn() } as unknown as CloudStorage;
  try {
    await expect(downloadFileObject(storage, 'key', dest, null, 'cipher', plain, () => false, null, '文件')).rejects.toThrow('E_SYNC_E2EE_PASSWORD_REQUIRED');
    await expect(downloadFileObject(storage, 'key', dest, null, null, encrypted, () => false, null, '文件')).rejects.toThrow('E_SYNC_E2EE_PLAINTEXT_LEGACY_REJECTED');
    expect(storage.getFile).not.toHaveBeenCalled();
  } finally { plain.dispose(); encrypted.dispose(); }
});

it('short file uploads cannot publish manifests; cancellation prevents starting a transfer', async () => {
  const storage = { putFile: vi.fn(async () => ''), stat: vi.fn(async () => ({ size: 1 })) } as unknown as CloudStorage;
  await expect(putFileAndVerifySize(storage, 'key', 'path', 2n, null, '工作区数据库', () => false, logger)).rejects.toThrow('不得写入清单');
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('期望=2, 实际=1'));
  vi.mocked(storage.putFile).mockClear();
  await expect(putFileAndVerifySize(storage, 'key', 'path', 2n, null, '工作区数据库', () => true, logger)).rejects.toThrow('cancel');
  expect(storage.putFile).not.toHaveBeenCalled();
});

it('file encryption marker policy fails closed and leaves password verification to the record gate', async () => {
  const storage = { get: vi.fn(async () => Buffer.from('marker')) } as unknown as CloudStorage;
  await expect(ensureFileUploadEncryptionPolicy(storage, true)).resolves.toBeUndefined();
  expect(storage.get).not.toHaveBeenCalled();
  await expect(ensureFileUploadEncryptionPolicy(storage, false)).rejects.toThrow('已拒绝文件级明文上传');
  vi.mocked(storage.get).mockRejectedValueOnce(new Error('offline'));
  await expect(ensureFileUploadEncryptionPolicy(storage, false)).rejects.toThrow('读取云端加密标记失败');
});

it('retains the transport cause across upload, size check and download errors', async () => {
  const cause = new DOMException('stopped', 'AbortError');
  const storage = {
    putFile: vi.fn().mockRejectedValueOnce(cause).mockResolvedValue('hash'),
    stat: vi.fn().mockRejectedValue(cause),
    supportsResumableDownload: () => false, getFile: vi.fn().mockRejectedValue(cause),
  } as unknown as CloudStorage;
  const upload = () => putFileAndVerifySize(storage, 'key', 'path', 2n, null, 'file', () => false, logger);
  const failed = await upload().catch(error => error);
  expect(failed.cause).toBe(cause);
  expect(shouldStopRetry(failed)).toBe(true);
  await expect(upload()).rejects.toMatchObject({ cause });
  const codec = await createPayloadCodec(undefined, null);
  const dest = join(await directory(), 'target');
  try {
    await expect(downloadFileObject(storage, 'key', dest, 'hash', null, codec, () => false, null, 'file'))
      .rejects.toMatchObject({ cause });
  } finally { codec.dispose(); }
});

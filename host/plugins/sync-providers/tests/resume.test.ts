import { writeDownload } from './local-fs-fixture.ts';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, rename, readFile, writeFile, access, rm, utimes } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DownloadWriteError, openDownloadFile } from '../src/fsutil.ts';
import { localFs, setLocalFs } from '../src/local-fs.ts';
import type { CloudStorage } from '../api.ts';
import { CloudStorageError } from '../src/errors.ts';
import { clearCancelToken, isTerminalTransferError, setCancelToken } from '../src/traits.ts';
import { getFileWithOptionalResume, reserveDownloadPart, downloadPartOwner, destResumeLen, persistDownload, contentKeyedPartPath, cleanupStaleParts } from '../src/resume.ts';

const dirs: string[] = [];
async function tempdir() { const dir = await mkdtemp(join(tmpdir(), 'sync-resume-')); dirs.push(dir); return dir; }
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

it('dest_resume_len_keeps_valid_prefix_and_drops_oversize', async () => {
  const dir = await tempdir();
  expect(await destResumeLen(join(dir, 'none'), 100)).toBe(0);
  const ok = join(dir, 'ok');
  await writeFile(ok, new Uint8Array(40).fill(1));
  expect(await destResumeLen(ok, 100)).toBe(40);
  await expect(access(ok)).resolves.toBeUndefined();
  const over = join(dir, 'over');
  await writeFile(over, new Uint8Array(200).fill(1));
  expect(await destResumeLen(over, 100)).toBe(0);
  await expect(access(over)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('persist_download_replaces_existing_dest_without_appending', async () => {
  const dir = await tempdir();
  const dest = join(dir, 'live.db'), part = join(dir, '.live.db.ds-dl.part');
  await writeFile(dest, 'OLD-CONTENT-SHOULD-GO');
  await writeFile(part, 'NEW');
  await persistDownload(part, dest);
  expect(await readFile(dest)).toEqual(Buffer.from('NEW'));
  await expect(access(part)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each(['directory', 'verification'])('checks cancellation after final %s work before replacing a download', async phase => {
  const dir = await tempdir(), part = join(dir, 'part'), dest = join(dir, 'lesson');
  await writeFile(part, 'download');
  await writeFile(dest, 'original');
  const local = localFs();
  let stopped = false;
  let verified = false;
  setLocalFs({ ...local, async mkdir(path, options) {
    const created = await local.mkdir(path, options);
    if (phase === 'directory') stopped = true;
    return created;
  } });
  try {
    const check = async () => {
      const current = await local.lstat(part);
      verified = true;
      if (phase === 'verification') stopped = true;
      return current;
    };
    await expect(persistDownload(part, dest, check, () => {
      if (stopped) throw new Error('cancelled');
    })).rejects.toThrow('cancelled');
    expect(verified).toBe(phase === 'verification');
    expect(await readFile(dest, 'utf8')).toBe('original');
    expect(await readFile(part, 'utf8')).toBe('download');
  } finally { setLocalFs(local); }
});

it('content_keyed_part_path_isolates_versions', () => {
  const dest = join(tmpdir(), 'workspace.db');
  const a = contentKeyedPartPath(dest, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  const b = contentKeyedPartPath(dest, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  expect(a).not.toBe(b);
  expect(basename(a)).toContain('aaaaaaaaaaaaaaaa');
  expect(basename(a).endsWith('.ds-dl.part')).toBe(true);
  expect(basename(contentKeyedPartPath(dest, 'not-hex'))).toBe('.workspace.db.unknown.ds-dl.part');
});

it.each([false, true])('checks the worker revision when flushing changes the timestamp (replaced: %s)', async replaced => {
  const dir = await tempdir(), dest = join(dir, 'asset.bin');
  const path = contentKeyedPartPath(dest, '1234');
  const local = localFs();
  const revision = Symbol();
  let flushed = false;
  setLocalFs({
    ...local,
    async open(name, flags) {
      const handle = await local.open(name, flags);
      if (name !== path) return handle;
      const stat = handle.stat.bind(handle);
      const close = handle.close.bind(handle);
      handle.stat = async () => Object.assign(await stat(), { revision, mtimeMs: 10 });
      handle.close = async () => { await close(); flushed = true; };
      return handle;
    },
    async lstat(name) {
      const stat = await local.lstat(name);
      return name === path && flushed
        ? Object.assign(stat, { revision: replaced ? Symbol() : revision, mtimeMs: 20 })
        : stat;
    },
  });
  try {
    const part = await reserveDownloadPart(dest, path, 'object', '1234');
    expect(flushed).toBe(true);
    if (replaced) await expect(part.check()).rejects.toThrow('已被替换');
    else await expect(part.check()).resolves.toMatchObject({ revision, size: 0 });
  } finally { setLocalFs(local); }
});

async function interrupt(dest: string, checksum: string, prefix: string) {
  const part = await reserveDownloadPart(dest, contentKeyedPartPath(dest, checksum), 'object', checksum);
  await writeDownload(part.path, prefix, part.verify);
  await part.pause();
  return part.path;
}

it('cleanup_stale_parts_keeps_only_current_hash', async () => {
  const dir = await tempdir(), dest = join(dir, 'asset.bin');
  const keep = await interrupt(dest, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'keep');
  const stale = await interrupt(dest, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'stale');
  const unrelated = join(dir, '.other.bin.cccccccc.ds-dl.part');
  await writeFile(unrelated, 'other');
  await cleanupStaleParts(dest, keep);
  await expect(access(keep)).resolves.toBeUndefined();
  await expect(access(stale)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(access(unrelated)).resolves.toBeUndefined();
});

it('preserves ordinary files and other downloads when destinations share a dotted prefix', async () => {
  const dir = await tempdir();
  const dest = join(dir, 'lesson.[a].txt');
  const keep = contentKeyedPartPath(dest, 'a'.repeat(64));
  const others = [
    keep, join(dir, '.lesson.[a].txt.deadbeef.ds-dl.part'), contentKeyedPartPath(dest + '.v2', 'b'.repeat(64)),
    contentKeyedPartPath(dest + '.unknown', 'invalid'),
    ...['notes', 'abc1234', 'abcdef01234567890', 'extra.abc1234'].map(tag => join(dir, '.lesson.[a].txt.' + tag + '.ds-dl.part')),
  ];
  for (const file of others) await writeFile(file, basename(file));
  for (const tag of ['12345678', '1234abcd5678', 'a'.repeat(15), 'unknown']) {
    const stale = join(dir, '.lesson.[a].txt.' + tag + '.ds-dl.part');
    expect(await interrupt(dest, tag, 'stale')).toBe(stale);
    await cleanupStaleParts(dest, keep);
    await expect(access(stale)).rejects.toMatchObject({ code: 'ENOENT' });
  }
  for (const file of others) expect(await readFile(file, 'utf8')).toBe(basename(file));
});

it('preserves a corrupt receipt and a same-name replacement on disk', async () => {
  const dir = await tempdir(), dest = join(dir, 'image.png');
  const checksum = 'af'.repeat(32);
  const original = await interrupt(dest, checksum, 'partial');
  const marker = (await readdir(dir)).find(name => name !== basename(original))!;
  const receipt = join(dir, marker);
  const bytes = await readFile(receipt);
  await writeFile(receipt, 'user memo');
  await cleanupStaleParts(dest, null);
  expect(await readFile(receipt, 'utf8')).toBe('user memo');
  const alt = await interrupt(dest, checksum, 'another partial');
  expect(alt).not.toBe(original);
  await cleanupStaleParts(dest, null);
  await expect(access(alt)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(receipt, 'utf8')).toBe('user memo');
  await writeFile(receipt, bytes);
  await rename(original, join(dir, 'saved'));
  await writeFile(original, 'partial');
  await cleanupStaleParts(dest, null);
  expect(await readFile(original, 'utf8')).toBe('partial');
  expect(await readFile(receipt)).toEqual(bytes);
});

it('separates complete object identities when filename tags agree', async () => {
  const dir = await tempdir(), dest = join(dir, 'slides.pdf');
  const first = 'a'.repeat(64), next = 'a'.repeat(16) + 'b'.repeat(48);
  const path = await interrupt(dest, first, 'old partial');
  expect(contentKeyedPartPath(dest, next)).toBe(path);
  const part = await reserveDownloadPart(dest, path, 'object', next);
  expect(part.path).not.toBe(path);
  expect((await readFile(part.path)).length).toBe(0);
  await cleanupStaleParts(dest, part.path);
  await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(access(part.path)).resolves.toBeUndefined();
});

it('recognizes line separators in the destination but excludes traversal components', () => {
  expect(downloadPartOwner('.line\u2028break.abcdef01.ds-dl.part')).toBe('line\u2028break');
  expect(downloadPartOwner('...abcdef01.ds-dl.part')).toBeNull();
  expect(downloadPartOwner('....unknown.ds-dl.part')).toBeNull();
});

it.each(['write', 'sync', 'occupied'])('leaves the same download usable after repeated receipt failures: %s', async failure => {
  const dir = await tempdir(), dest = join(dir, 'lesson.pdf'), checksum = 'ab'.repeat(32);
  const local = localFs(), occupied = new Set<string>();
  await writeFile(dest, 'original');
  setLocalFs({
    ...local,
    async open(path, flags, mode) {
      if (flags !== 'wx' || !basename(path).startsWith('.download-')) return local.open(path, flags, mode);
      if (failure === 'occupied') {
        occupied.add(path);
        await writeFile(path, 'memo', { flag: 'wx' });
      }
      const file = await local.open(path, flags, mode);
      const full = () => Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return {
        ...file,
        async writeFile(bytes) {
          if (failure !== 'write') return file.writeFile(bytes);
          await file.writeFile(bytes.subarray(0, 12));
          throw full();
        },
        async sync() { throw full(); },
      };
    },
  });
  try {
    for (let i = 0; i < 4; i++) {
      const part = await reserveDownloadPart(dest, contentKeyedPartPath(dest, checksum), 'key', checksum);
      await writeDownload(part.path, 'prefix', part.verify);
      await expect(part.pause()).rejects.toThrow(failure === 'occupied' ? /占用/ : /disk full/);
      expect(await readFile(dest, 'utf8')).toBe('original');
      expect((await readdir(dir)).sort()).toEqual(['lesson.pdf', ...Array.from(occupied, path => basename(path))].sort());
    }
  } finally { setLocalFs(local); }
  for (const path of occupied) expect(await readFile(path, 'utf8')).toBe('memo');
  const recovered = await reserveDownloadPart(dest, contentKeyedPartPath(dest, checksum), 'key', checksum);
  await writeFile(recovered.path, 'complete');
  await persistDownload(recovered.path, dest);
  expect(await readFile(dest, 'utf8')).toBe('complete');
});

it('retries a busy stale checkpoint without losing its receipt', async () => {
  const dir = await tempdir(), dest = join(dir, 'lesson.pdf');
  const stale = await interrupt(dest, 'cd'.repeat(32), 'prefix');
  const local = localFs();
  setLocalFs({ ...local, async rm(path, options) {
    if (path === stale) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return local.rm(path, options);
  } });
  try { await expect(cleanupStaleParts(dest, null)).rejects.toMatchObject({ code: 'EBUSY' }); }
  finally { setLocalFs(local); }
  expect(await readFile(stale, 'utf8')).toBe('prefix');
  await cleanupStaleParts(dest, null);
  expect(await readdir(dir)).toEqual([]);
});

it('keeps replacements of the receipt and part if a write fails', async () => {
  const dir = await tempdir(), dest = join(dir, 'lesson.pdf'), checksum = 'ab'.repeat(32);
  const part = await reserveDownloadPart(dest, contentKeyedPartPath(dest, checksum), 'key', checksum);
  await writeDownload(part.path, 'prefix', part.verify);
  const local = localFs();
  let receipt = '';
  setLocalFs({ ...local, async open(path, flags, mode) {
    const file = await local.open(path, flags, mode);
    if (flags !== 'wx') return file;
    receipt = path;
    return { ...file, async writeFile() {
      await rename(path, join(dir, 'saved'));
      await writeFile(path, 'note');
      await rename(part.path, join(dir, 'saved-part'));
      await writeFile(part.path, 'memo!!');
      throw new Error('interrupted');
    } };
  } });
  try { await expect(part.pause()).rejects.toThrow('interrupted'); }
  finally { setLocalFs(local); }
  expect(await readFile(receipt, 'utf8')).toBe('note');
  expect(await readFile(part.path, 'utf8')).toBe('memo!!');
});

it('resumes four interrupted writes without reopening the prefix to park it', async () => {
  const dir = await tempdir(), dest = join(dir, 'handout.pdf'), checksum = 'cd'.repeat(32);
  const preferred = contentKeyedPartPath(dest, checksum);
  const local = localFs();
  for (let attempt = 0; attempt < 4; attempt++) {
    const part = await reserveDownloadPart(dest, preferred, 'object', checksum);
    expect(part.path).toBe(preferred);
    await writeDownload(part.path, 'abc', part.verify, 3 * attempt);
    let busy = true;
    setLocalFs({ ...local,
      async lstat(path) {
        if (path === preferred && busy) {
          busy = false;
          throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        }
        return local.lstat(path);
      },
      async open(path, flags, mode) {
        if (path === preferred && flags === 'r') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return local.open(path, flags, mode);
      },
    });
    try { await part.pause(); } finally { setLocalFs(local); }
    expect(await readFile(preferred, 'utf8')).toBe('abc'.repeat(attempt + 1));
    expect(await readdir(dir)).toHaveLength(2);
  }
  await cleanupStaleParts(dest, null);
  expect(await readdir(dir)).toEqual([]);
});

it('reuses the first slot after a transient stat failure on each new download handle', async () => {
  const dir = await tempdir(), dest = join(dir, 'notes'), checksum = 'bc'.repeat(32);
  const path = contentKeyedPartPath(dest, checksum);
  const disk = localFs();
  let failures = 0;
  setLocalFs({ ...disk, async open(name, flags, mode) {
    const file = await disk.open(name, flags, mode);
    if (flags !== 'wx') return file;
    let first = true;
    return { ...file, async stat() {
      if (!first) return file.stat();
      first = false;
      failures++;
      throw Object.assign(new Error('temporarily unavailable'), { code: 'EIO' });
    } };
  } });
  try {
    for (let i = 0; i < 5; i++) {
      const part = await reserveDownloadPart(dest, path, 'notes', checksum);
      expect(part.path).toBe(path);
      expect((await part.check()).size).toBe(0);
      await part.pause();
      expect(await readdir(dir)).toEqual([]);
    }
    expect(failures).toBe(5);
  } finally { setLocalFs(disk); }
});

it('reuses the first empty slot after four interruptions with a busy removal', async () => {
  const dir = await tempdir(), dest = join(dir, 'notes');
  const hash = createHash('sha256').update('complete').digest('hex');
  const path = contentKeyedPartPath(dest, hash);
  const take = () => reserveDownloadPart(dest, path, 'notes', hash);
  const disk = localFs();
  await writeFile(dest, 'original');
  let removals = 0;
  setLocalFs({ ...disk, async rm(name, options) {
    if (name === path && ++removals % 2 === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return disk.rm(name, options);
  } });
  try {
    for (let i = 1; i <= 4; i++) {
      const part = await take();
      expect(part.path).toBe(path);
      await part.pause();
      expect(removals).toBe(i * 2);
      expect(await readFile(dest, 'utf8')).toBe('original');
      expect(await readdir(dir)).toEqual(['notes']);
    }
  } finally { setLocalFs(disk); }
  const recovered = await take();
  expect(recovered.path).toBe(path);
  await writeDownload(path, 'complete', recovered.verify);
  await persistDownload(path, dest, () => recovered.check(hash));
  expect(await readFile(dest, 'utf8')).toBe('complete');
  expect(await readdir(dir)).toEqual(['notes']);
});

it.each(['replaced', 'rewritten', 'busy', 'denied'])('stops removing an empty reservation when %s', async state => {
  const dir = await tempdir(), dest = join(dir, 'notes'), hash = 'ab'.repeat(32);
  const path = contentKeyedPartPath(dest, hash);
  const part = await reserveDownloadPart(dest, path, 'notes', hash);
  const disk = localFs();
  const failure = Object.assign(new Error(state), { code: state === 'denied' ? 'EACCES' : 'EBUSY' });
  let removals = 0;
  setLocalFs({ ...disk, async rm(name, options) {
    if (++removals > 1 && state !== 'busy') return disk.rm(name, options);
    if (state === 'replaced') {
      await rename(path, path + '.saved');
      await writeFile(path, '');
    }
    if (state === 'rewritten') await writeFile(path, 'memo');
    throw failure;
  } });
  try {
    if (state === 'busy' || state === 'denied') await expect(part.pause()).rejects.toBe(failure);
    else await expect(part.pause()).rejects.toThrow('替换');
  } finally { setLocalFs(disk); }
  expect(removals).toBe(state === 'busy' ? 2 : 1);
  expect(await readFile(path, 'utf8')).toBe(state === 'rewritten' ? 'memo' : '');
});

it.each(['owned', 'busy', 'replaced', 'rewritten'])('checks the initial reservation after close reports an error: %s', async state => {
  const dir = await tempdir(), dest = join(dir, 'notes'), hash = 'ab'.repeat(32);
  const path = contentKeyedPartPath(dest, hash);
  const disk = localFs();
  const failure = Object.assign(new Error('close failed'), { code: 'EIO' });
  let closes = 0, removals = 0;
  setLocalFs({ ...disk,
    async open(name, flags, mode) {
      const file = await disk.open(name, flags, mode);
      if (flags !== 'wx') return file;
      return { ...file, async close() {
        closes++;
        await file.close();
        if (state === 'replaced') {
          await rename(path, path + '.saved');
          await writeFile(path, '');
        }
        if (state === 'rewritten') await writeFile(path, 'memo');
        throw failure;
      } };
    },
    async rm(name, options) {
      removals++;
      if (state === 'busy' && removals === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return disk.rm(name, options);
    },
  });
  try { await expect(reserveDownloadPart(dest, path, 'notes', hash)).rejects.toBe(failure); }
  finally { setLocalFs(disk); }
  expect(closes).toBe(1);
  if (state === 'owned' || state === 'busy') {
    expect(removals).toBe(state === 'busy' ? 2 : 1);
    expect(await readdir(dir)).toEqual([]);
  } else {
    expect(removals).toBe(0);
    expect(await readFile(path, 'utf8')).toBe(state === 'rewritten' ? 'memo' : '');
  }
});

it('does not claim a reservation filled before the handle can be checked', async () => {
  const dir = await tempdir(), dest = join(dir, 'notes'), checksum = 'de'.repeat(32);
  const path = contentKeyedPartPath(dest, checksum);
  const disk = localFs();
  setLocalFs({ ...disk, async open(name, flags, mode) {
    const file = await disk.open(name, flags, mode);
    if (flags === 'wx') await file.writeFile(Buffer.from('edit'));
    return file;
  } });
  try { await expect(reserveDownloadPart(dest, path, 'notes', checksum)).rejects.toThrow('已变化'); }
  finally { setLocalFs(disk); }
  expect(await readFile(path, 'utf8')).toBe('edit');
});

it.each(['owned', 'replaced', 'rewritten', 'unreadable'])('handles a failed fstat after resetting a nonempty checkpoint: %s', async state => {
  const dir = await tempdir(), dest = join(dir, 'book');
  const hash = createHash('sha256').update('abcdef').digest('hex');
  const path = contentKeyedPartPath(dest, hash);
  const take = () => reserveDownloadPart(dest, path, 'object', hash);
  const local = localFs();
  const failure = Object.assign(new Error('reset fstat failed'), { code: 'EIO' });
  await writeFile(dest, 'original');
  setLocalFs({ ...local, async open(name, flags, mode) {
    const file = await local.open(name, flags, mode);
    if (name !== path || flags !== 'r+') return file;
    let reset = false;
    return { ...file,
      async truncate(size) {
        await file.truncate!(size);
        reset = true;
      },
      async stat() {
        if (!reset) return file.stat();
        reset = state === 'unreadable';
        if (state === 'replaced') {
          await rename(path, path + '.saved');
          await writeFile(path, '');
        }
        if (state === 'rewritten') await writeFile(path, 'new');
        throw failure;
      },
    };
  } });
  try {
    for (let i = 0; i < (state === 'owned' ? 5 : 1); i++) {
      expect(await interrupt(dest, hash, 'abc')).toBe(path);
      const part = await take();
      expect(part.path).toBe(path);
      expect((await part.check()).size).toBe(3);
      const attempt = writeDownload(path, 'abcdef', part.verify);
      await expect(attempt).rejects.toThrow(failure.message);
      if (state === 'owned') {
        await part.pause();
        expect(await readdir(dir)).toEqual(['book']);
      } else {
        await expect(part.pause()).rejects.toThrow('替换');
        await cleanupStaleParts(dest, null);
        expect(await readFile(path, 'utf8')).toBe(state === 'rewritten' ? 'new' : '');
      }
      expect(await readFile(dest, 'utf8')).toBe('original');
      await expect(attempt).rejects.toBeInstanceOf(DownloadWriteError);
      await expect(attempt).rejects.toHaveProperty('cause', failure);
    }
  } finally { setLocalFs(local); }
  if (state !== 'owned') return;
  expect(await interrupt(dest, hash, 'abc')).toBe(path);
  const recovered = await take();
  expect(recovered.path).toBe(path);
  await writeDownload(path, 'abcdef', recovered.verify);
  await persistDownload(path, dest, () => recovered.check(hash));
  expect(await readFile(dest, 'utf8')).toBe('abcdef');
  expect(await readdir(dir)).toEqual(['book']);
});

it.each([3, 6])('recovers the accepted prefix when fstat fails after writing %i bytes', async count => {
  const dir = await tempdir(), dest = join(dir, 'book'), checksum = 'ab'.repeat(32);
  const take = () => reserveDownloadPart(dest, contentKeyedPartPath(dest, checksum), 'book', checksum);
  const part = await take(), local = localFs();
  setLocalFs({ ...local, async open(path, flags, mode) {
    const handle = await local.open(path, flags, mode);
    if (flags !== 'r+') return handle;
    let fail = false;
    return { ...handle,
      async write(data, offset, _length, position) {
        const result = await handle.write(data, offset, count, position);
        fail = true;
        return result;
      },
      async stat() {
        if (!fail) return handle.stat();
        fail = false;
        throw Object.assign(new Error('fstat failed'), { code: 'EIO' });
      },
    };
  } });
  try { await expect(writeDownload(part.path, 'abcdef', part.verify)).rejects.toThrow('fstat failed'); }
  finally { setLocalFs(local); }
  await part.pause();
  const resumed = await take();
  expect(resumed.path).toBe(part.path);
  expect((await resumed.check()).size).toBe(count);
  expect(await readFile(resumed.path, 'utf8')).toBe('abcdef'.slice(0, count));
  await resumed.pause();
  await cleanupStaleParts(dest, null);
  expect(await readdir(dir)).toEqual([]);
});

it.each(['EFBIG', 'ENOSPC'])('keeps the accepted prefix after a short write followed by %s', async code => {
  const dir = await tempdir(), dest = join(dir, 'book'), checksum = 'ab'.repeat(32);
  const take = () => reserveDownloadPart(dest, contentKeyedPartPath(dest, checksum), 'book', checksum);
  const part = await take(), local = localFs();
  const positions: Array<number | null | undefined> = [];
  setLocalFs({ ...local, async open(path, flags, mode) {
    const handle = await local.open(path, flags, mode);
    if (flags !== 'r+') return handle;
    return { ...handle, async write(data, offset, _length, position) {
      positions.push(position);
      if (position) throw Object.assign(new Error(code), { code });
      return handle.write(data, offset, 3, position);
    } };
  } });
  try { await expect(writeDownload(part.path, 'abcdef', part.verify)).rejects.toThrow(code); }
  finally { setLocalFs(local); }
  expect(positions).toEqual([0, 3]);
  await part.pause();
  const resumed = await take();
  expect(resumed.path).toBe(part.path);
  expect((await resumed.check()).size).toBe(3);
  await writeDownload(resumed.path, 'def', resumed.verify, 3);
  expect(await readFile(part.path, 'utf8')).toBe('abcdef');
  await resumed.pause();
  await cleanupStaleParts(dest, null);
  expect(await readdir(dir)).toEqual([]);
});

it.each([false, true])('keeps the verified digest across a source time read failure (edited %s)', async edited => {
  const dir = await tempdir(), dest = join(dir, 'book');
  const hash = createHash('sha256').update('data').digest('hex');
  const part = await reserveDownloadPart(dest, contentKeyedPartPath(dest, hash), 'book', hash);
  await writeDownload(part.path, 'data', part.verify);
  await part.check(hash);
  await utimes(part.path, 123, 123);
  if (edited) await writeFile(part.path, 'memo');
  const local = localFs();
  setLocalFs({ ...local, async open() { throw new Error('EMFILE'); } });
  try { await expect(part.confirm(hash)).rejects.toThrow('EMFILE'); }
  finally { setLocalFs(local); }
  if (edited) await expect(part.pause(hash)).rejects.toThrow('替换');
  else await part.pause(hash);
  await cleanupStaleParts(dest, null);
  if (edited) expect(await readFile(part.path, 'utf8')).toBe('memo');
  expect(await readdir(dir)).toEqual(edited ? [basename(part.path)] : []);
});

it.each(['timestamp', 'pause'])('keeps the accepted prefix after a single lstat failure at %s', async stage => {
  const dir = await tempdir(), dest = join(dir, 'book');
  const hash = createHash('sha256').update('data').digest('hex');
  const take = () => reserveDownloadPart(dest, contentKeyedPartPath(dest, hash), 'book', hash);
  const part = await take(), local = localFs();
  await writeDownload(part.path, stage === 'pause' ? 'da' : 'data', part.verify);
  if (stage === 'timestamp') {
    await part.check(hash);
    await utimes(part.path, 123, 123);
  }
  let failed = false;
  setLocalFs({ ...local, async lstat(path) {
    if (!failed && path === part.path) {
      failed = true;
      throw Object.assign(new Error('read failed'), { code: 'EIO' });
    }
    return local.lstat(path);
  } });
  try {
    if (stage === 'timestamp') await expect(part.confirm(hash)).rejects.toThrow('read failed');
    await part.pause();
  } finally { setLocalFs(local); }
  expect(failed).toBe(true);
  const next = await take();
  expect(next.path).toBe(part.path);
  expect((await next.check()).size).toBe(stage === 'pause' ? 2 : 4);
  if (stage === 'pause') await writeDownload(next.path, 'ta', next.verify, 2);
  expect(await readFile(next.path, 'utf8')).toBe('data');
  await next.remove();
  expect(await readdir(dir)).toEqual([]);
});

it('never adopts a note written while waiting for the first response', async () => {
  const dir = await tempdir(), dest = join(dir, 'lesson');
  const part = await reserveDownloadPart(dest, contentKeyedPartPath(dest, 'unknown'), 'book', null);
  await writeFile(part.path, 'memo');
  await expect(part.pause()).rejects.toThrow('替换');
  await cleanupStaleParts(dest, null);
  expect(await readFile(part.path, 'utf8')).toBe('memo');
  expect(await readdir(dir)).toEqual([basename(part.path)]);
});

it.each(['receipt', 'part', 'recheck', 'remove'])('keeps the original receipt until cleanup succeeds: %s', async failure => {
  const dir = await tempdir(), dest = join(dir, 'chapter');
  const part = await interrupt(dest, 'ef'.repeat(32), 'prefix');
  const receipt = join(dir, (await readdir(dir)).find(name => name !== basename(part))!);
  const bytes = await readFile(receipt);
  const local = localFs();
  const busy = () => Object.assign(new Error('busy'), { code: 'EBUSY' });
  let checks = 0;
  setLocalFs({ ...local,
    async open(path, flags, mode) {
      if (flags === 'wx') throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      if ((failure === 'receipt' && path === receipt) || (failure === 'part' && path === part)) throw busy();
      return local.open(path, flags, mode);
    },
    async lstat(path) {
      if (failure === 'recheck' && path === part && ++checks === 2) throw busy();
      return local.lstat(path);
    },
    async rm(path, options) {
      if (failure === 'remove' && path === part) throw busy();
      return local.rm(path, options);
    },
  });
  try { await expect(cleanupStaleParts(dest, null)).rejects.toThrow(/busy|os error 16/i); }
  finally { setLocalFs(local); }
  expect(await readFile(receipt)).toEqual(bytes);
  expect(await readFile(part, 'utf8')).toBe('prefix');
  await cleanupStaleParts(dest, null);
  expect(await readdir(dir)).toEqual([]);
});

it('does not exhaust reservations when no descriptors remain after verification', async () => {
  const dir = await tempdir(), dest = join(dir, 'lesson.pdf');
  const hash = createHash('sha256').update('verified').digest('hex');
  const local = localFs();
  for (let index = 0; index < 4; index++) {
    const part = await reserveDownloadPart(dest, contentKeyedPartPath(dest, hash), 'book', hash);
    await writeDownload(part.path, 'verified', part.verify);
    setLocalFs({ ...local, async open() {
      throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    } });
    try { await expect(part.pause(hash)).rejects.toThrow(); }
    finally { setLocalFs(local); }
    expect(await readdir(dir)).toEqual([]);
  }
});

it.each(['stat', 'remove'])('reclaims a detached receipt after a persistent %s failure', async failure => {
  const dir = await tempdir(), dest = join(dir, 'chapter');
  const part = await interrupt(dest, 'cd'.repeat(32), 'prefix');
  const receipt = join(dir, (await readdir(dir)).find(name => name !== basename(part))!);
  const bytes = await readFile(receipt);
  const local = localFs();
  let removed = false;
  const busy = () => Object.assign(new Error('busy'), { code: 'EBUSY' });
  setLocalFs({ ...local,
    async lstat(path) {
      if (failure === 'stat' && path === receipt && removed) throw busy();
      return local.lstat(path);
    },
    async rm(path, options) {
      if (failure === 'remove' && path === receipt) throw busy();
      await local.rm(path, options);
      if (path === part) removed = true;
    },
  });
  try { await expect(cleanupStaleParts(dest, null)).rejects.toMatchObject({ code: 'EBUSY' }); }
  finally { setLocalFs(local); }
  expect(removed).toBe(true);
  expect(await readFile(receipt)).toEqual(bytes);
  await cleanupStaleParts(dest, null);
  expect(await readdir(dir)).toEqual([]);
});

it('leaves an unrelated copy or damaged record alone when its prefix is absent', async () => {
  const dir = await tempdir(), dest = join(dir, 'chapter');
  const part = await interrupt(dest, 'ab'.repeat(32), 'prefix');
  const receipt = join(dir, (await readdir(dir)).find(name => name !== basename(part))!);
  const bytes = await readFile(receipt);
  await rm(part);
  await rename(receipt, receipt + '.original');
  await writeFile(receipt, bytes);
  await cleanupStaleParts(dest, null);
  expect(await readFile(receipt)).toEqual(bytes);
  await rename(receipt + '.original', receipt);
  bytes[45] = bytes[45] === 97 ? 98 : 97;
  await writeFile(receipt, bytes);
  await cleanupStaleParts(dest, null);
  expect(await readFile(receipt)).toEqual(bytes);
});

it.each([false, true])('does not release a prefix before syncing its record (failure %s)', async fail => {
  const dir = await tempdir(), dest = join(dir, 'chapter');
  const checksum = 'cd'.repeat(32);
  const preferred = contentKeyedPartPath(dest, checksum);
  const take = () => reserveDownloadPart(dest, preferred, 'book', checksum);
  const first = await take();
  await writeDownload(first.path, 'prefix', first.verify);
  const local = localFs();
  let attempted = false;
  setLocalFs({ ...local, async open(path, flags, mode) {
    const file = await local.open(path, flags, mode);
    if (flags !== 'wx' || !basename(path).startsWith('.download-')) return file;
    return { ...file, async sync() {
      await expect(take()).rejects.toThrow('正在使用');
      attempted = true;
      if (fail) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      await file.sync();
    } };
  } });
  try {
    if (fail) await expect(first.pause()).rejects.toMatchObject({ code: 'ENOSPC' });
    else await first.pause();
  } finally { setLocalFs(local); }
  expect(attempted).toBe(true);
  if (fail) expect(await readdir(dir)).toEqual([]);
  else {
    const marker = (await readdir(dir)).find(name => name.startsWith('.download-'))!;
    const bytes = await readFile(join(dir, marker));
    expect(bytes.length).toBeLessThanOrEqual(160);
    expect(bytes.toString()).not.toContain(basename(dest));
    expect(await readFile((await take()).path, 'utf8')).toBe('prefix');
  }
});

function resumable(getFileResumable: CloudStorage['getFileResumable']) {
  return {
    supportsResumableDownload: () => true,
    stat: async () => ({ size: 8 }),
    getFileResumable,
  } as unknown as CloudStorage;
}

it.each([
  new CloudStorageError('Configuration', 'invalid destination'),
  new CloudStorageError('Validation', 'invalid range'),
  new CloudStorageError('FileSystem', 'disk full'),
  new CloudStorageError('Network', 'GET 失败（已重试 3 次）'),
  new Error('HTTP 429'),
  new Error('[E_CLOUD_RATE_LIMITED]'),
  new DOMException('stopped', 'AbortError'),
])('keeps the partial file and stops after %s', async error => {
  const part = join(await tempdir(), 'object.part');
  await writeFile(part, 'abc');
  const get = vi.fn().mockRejectedValue(error);
  await expect(getFileWithOptionalResume(resumable(get), 'object', part)).rejects.toBe(error);
  expect(get).toHaveBeenCalledExactlyOnceWith('object', part, 3, undefined);
  expect(await readFile(part, 'utf8')).toBe('abc');
});

it('does not start a second GET when cancellation interrupts a resumable transfer', async () => {
  const part = join(await tempdir(), 'object.part');
  const controller = new AbortController();
  setCancelToken(controller.signal);
  const get = vi.fn(async () => {
    await writeFile(part, 'abc');
    controller.abort();
    throw new CloudStorageError('Network', 'connection closed');
  });
  try {
    await expect(getFileWithOptionalResume(resumable(get), 'object', part)).rejects.toThrow('已取消');
    expect(get).toHaveBeenCalledTimes(1);
    expect(await readFile(part, 'utf8')).toBe('abc');
  } finally { clearCancelToken(); }
});

it('marks the last interrupted resume attempt as terminal for outer callers', async () => {
  const part = join(await tempdir(), 'object.part');
  const interrupted = new CloudStorageError('Network', 'connection closed');
  const get = vi.fn().mockRejectedValue(interrupted);
  const error = await getFileWithOptionalResume(resumable(get), 'object', part).catch(error => error);
  expect(get).toHaveBeenCalledTimes(3);
  expect(isTerminalTransferError(error)).toBe(true);
  expect(error.cause).toBe(interrupted);
});

it.each([false, true])('guards an earlier span of a resumed prefix before appending (edited %s)', async edited => {
  const dir = await tempdir(), dest = join(dir, 'notes');
  const hash = createHash('sha256').update('hello').digest('hex');
  const path = await interrupt(dest, hash, 'h');
  const part = await reserveDownloadPart(dest, path, 'object', hash);
  const output = await openDownloadFile(part.path, 1, part.verify);
  try {
    await output.write(Buffer.from('e'));
    if (edited) {
      await writeFile(path, 'me');
      await expect(output.write(Buffer.from('llo'))).rejects.toThrow('下载断点');
    } else await output.write(Buffer.from('llo'));
  } finally { await output.close(); }
  expect(await readFile(path, 'utf8')).toBe(edited ? 'me' : 'hello');
});

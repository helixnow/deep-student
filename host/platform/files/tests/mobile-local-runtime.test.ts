import { describe, expect, it } from 'vitest';
import { MobileLocalRuntime, beginMobileStagedUpload, appendMobileStagedUpload, abortMobileStagedUpload } from '../mobile-local-runtime.ts';
import type { FilesService } from '../api.ts';

describe('mobile staged uploads', () => {
  it.each(['document.pdf', 'audio.mp3', 'video.mp4'])('consumes >8 MiB %s across chunks and exposes a media-readable path', name => {
    const tree = new MobileLocalRuntime('/app', () => undefined);
    const bytes = new Uint8Array(9 * 1024 * 1024).fill(37);
    const id = beginMobileStagedUpload(name, bytes.length);
    expect(appendMobileStagedUpload(id, 0, bytes.subarray(0, 4 * 1024 * 1024))).toBe(4 * 1024 * 1024);
    expect(appendMobileStagedUpload(id, 4 * 1024 * 1024, bytes.subarray(4 * 1024 * 1024))).toBe(bytes.length);
    const staged = tree.views().vfs.takeStagedUpload(id);
    expect(staged.name()).toBe(name);
    expect(staged.size()).toBe(bytes.length);
    expect(tree.fileLen(staged.path())).toBe(bytes.length);
    expect(staged.readBounded(bytes.length).every(byte => byte === 37)).toBe(true);
    expect(() => staged.readBounded(8 * 1024 * 1024)).toThrow('File too large');
    expect(() => tree.views().vfs.takeStagedUpload(id)).toThrow('Unknown');
    staged.dispose();
    expect(tree.exists(staged.path())).toBe(false);
  });

  it('decodes Android base64 and rejects incomplete, aborted and out-of-order uploads', () => {
    const tree = new MobileLocalRuntime('/app', () => undefined);
    const id = beginMobileStagedUpload('a.pdf', 3);
    expect(() => appendMobileStagedUpload(id, 1, 'AQID')).toThrow('Unexpected chunk offset');
    expect(appendMobileStagedUpload(id, 0, 'AQID')).toBe(3);
    const staged = tree.views().vfs.takeStagedUpload(id);
    expect([...staged.readBounded(3)]).toEqual([1, 2, 3]);
    staged.dispose();
    expect(tree.exists(staged.path())).toBe(false);
    expect(() => staged.readBounded(3)).toThrow();
    const incomplete = beginMobileStagedUpload('b.pdf', 3);
    expect(() => tree.views().vfs.takeStagedUpload(incomplete)).toThrow('Upload incomplete');
    const aborted = beginMobileStagedUpload('c.pdf', 3);
    abortMobileStagedUpload(aborted);
    abortMobileStagedUpload(aborted);
    expect(() => tree.views().vfs.takeStagedUpload(aborted)).toThrow('Unknown');
  });
});

function fakeFiles(store: Map<string, Uint8Array>): Partial<FilesService> {
  const dirs = new Set<string>(['/']);
  const ensure = (path: string): void => {
    const parts = path.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) { current += `/${part}`; dirs.add(current); }
  };
  return {
    exists: async (path: string) => store.has(path) || dirs.has(path)
      || [...store.keys()].some(key => key.startsWith(`${path}/`)),
    stat: async (path: string) => ({
      kind: 'file', size: store.get(path)!.byteLength, modifiedMs: 1, createdMs: null, unixMode: null,
    }),
    openRead: async path => new ReadableStream({
      start(controller) {
        const data = store.get(path)!;
        controller.enqueue(data.slice(0, 1));
        controller.enqueue(data.slice(1));
        controller.close();
      },
    }),
    readBytes: async (path: string) => {
      const bytes = store.get(path);
      if (bytes === undefined) throw new Error(`missing ${path}`);
      return bytes.slice();
    },
    writeBytes: async (path: string, data: Uint8Array) => { ensure(path); store.set(path, data.slice()); },
    mkdir: async (path: string) => { ensure(path); },
    rm: async (path: string, options?: { recursive?: boolean }) => {
      for (const key of [...store.keys()]) {
        if (key === path || (options?.recursive === true && key.startsWith(`${path}/`))) store.delete(key);
      }
    },
    rename: async (from: string, to: string) => {
      const bytes = store.get(from);
      if (bytes !== undefined) { store.delete(from); store.set(to, bytes); }
    },
    copyFile: async (from: string, to: string) => {
      const bytes = store.get(from);
      if (bytes !== undefined) store.set(to, bytes.slice());
    },
    append: async (path: string, data: Uint8Array) => {
      const existing = store.get(path) ?? new Uint8Array(0);
      const next = new Uint8Array(existing.byteLength + data.byteLength);
      next.set(existing, 0); next.set(data, existing.byteLength); store.set(path, next);
    },
    async *walk(root: string) {
      for (const [path, bytes] of store.entries()) {
        if (path === root || path.startsWith(`${root}/`)) {
          yield { name: path.split('/').pop()!, path, kind: 'file' as const,
            relativePath: path.slice(root.length), depth: 1 };
        }
      }
    },
  };
}

function runtime(): MobileLocalRuntime {
  const store = new Map<string, Uint8Array>();
  const files = fakeFiles(store) as FilesService;
  return new MobileLocalRuntime('/deep-student', () => files);
}

describe('mobile local runtime', () => {
  it('mounts just the interrupted cloud download on demand after a Worker restart', async () => {
    const root = '/deep-student/backups/cloud-downloads';
    const part = `${root}/.v1.${'a'.repeat(64)}.zip.part`;
    const other = `${root}/.v1.${'b'.repeat(64)}.zip.part`;
    const saved = Uint8Array.of(10, 20, 30);
    const disk = new Map([[part, saved], [other, Uint8Array.of(75)]]);
    const files = fakeFiles(disk) as FilesService;
    files.writeAtomic = files.writeBytes;
    const tree = new MobileLocalRuntime('/deep-student', () => files);
    await tree.startHydration();
    expect(tree.exists(part)).toBe(false);
    const provider = tree.views().providerFiles;
    await provider.prepareDownloadPartial!(part);
    expect(tree.exists(other)).toBe(false);
    expect((await provider.lstat(part)).size).toBe(3);
    const handle = await provider.open(part, 'a');
    try { await handle.write(Uint8Array.of(40)); }
    finally { await handle.close(); }
    expect(await provider.readFile(part)).toEqual(Uint8Array.of(10, 20, 30, 40));
    expect(disk.get(part)).toEqual(Uint8Array.of(10, 20, 30, 40));
    expect(disk.get(other)).toEqual(Uint8Array.of(75));
  });

  it('serves synchronous writes, reads, renames and deletes', () => {
    const r = runtime();
    r.writeBytes('/deep-student/notes_assets/a.txt', new TextEncoder().encode('hello'));
    expect(r.exists('/deep-student/notes_assets/a.txt')).toBe(true);
    expect(r.isFile('/deep-student/notes_assets/a.txt')).toBe(true);
    expect(r.isDir('/deep-student/notes_assets')).toBe(true);
    expect(r.fileLen('/deep-student/notes_assets/a.txt')).toBe(5);
    expect(r.readText('/deep-student/notes_assets/a.txt')).toBe('hello');
    expect(r.readDirNames('/deep-student/notes_assets')).toEqual(['a.txt']);
    r.rename('/deep-student/notes_assets/a.txt', '/deep-student/notes_assets/b.txt');
    expect(r.exists('/deep-student/notes_assets/a.txt')).toBe(false);
    expect(r.readText('/deep-student/notes_assets/b.txt')).toBe('hello');
    r.removeForce('/deep-student/notes_assets/b.txt');
    expect(r.exists('/deep-student/notes_assets/b.txt')).toBe(false);
  });

  it('indexes a stored file without reading its bytes and bounds an fd read to the requested range', async () => {
    const path = '/deep-student/slots/slotA/attachments/lecture';
    const data = Uint8Array.of(10, 20, 30, 40);
    const disk = new Map([[path, data]]);
    const files = fakeFiles(disk) as FilesService;
    const reads: Array<[number | undefined, number | undefined]> = [];
    files.openLocalSnapshot = async () => ({
      size: data.length, modifiedMs: 1500,
      read(start, end) { reads.push([start, end]); return data.slice(start, end); },
    });
    const tree = new MobileLocalRuntime('/deep-student', () => files);
    await tree.startHydration();
    expect(tree.fileLen(path)).toBe(4);
    expect(tree.statShape(path).mtimeMs).toBe(1500);
    const fd = tree.openFd(path, 'r');
    expect(reads).toEqual([]);
    const bytes = new Uint8Array(2);
    expect(tree.readFd(fd, bytes, 0, 2, 1)).toBe(2);
    tree.closeFd(fd);
    expect([...bytes]).toEqual([20, 30]);
    expect(reads).toEqual([[1, 3]]);
  });

  it('keeps open readers on the original file when both path and version change', async () => {
    const a = '/deep-student/slots/slotA/attachments/book';
    const b = a + '-renamed';
    const bytes = Uint8Array.of(10, 20, 30, 40);
    const disk = new Map([[a, bytes]]);
    const files = fakeFiles(disk) as FilesService;
    files.writeAtomic = files.writeBytes;
    files.stat = async path => ({ kind: 'file', size: disk.get(path)!.length, modifiedMs: 1, createdMs: null, unixMode: null });
    files.openLocalSnapshot = async path => {
      const version = disk.get(path)!;
      return { size: version.length, modifiedMs: 1, read(start, end) {
        if (disk.get(path) !== version) throw new Error('Invalidated disk snapshot');
        return version.slice(start, end);
      } };
    };
    const tree = new MobileLocalRuntime('/deep-student', () => files);
    await tree.startHydration();
    const fs = tree.views().providerFiles;
    const handle = await fs.open(a, 'r');
    const chunks = fs.readChunks(a, 2)[Symbol.asyncIterator]();
    expect((await chunks.next()).value).toEqual(bytes.slice(0, 2));
    await fs.rename(a, b);
    await fs.writeFile(b, Uint8Array.of(99));
    expect((await handle.stat()).size).toBe(4);
    const old = new Uint8Array(4);
    expect((await handle.read(old, 0, old.length, null)).bytesRead).toBe(4);
    expect(old).toEqual(bytes);
    expect((await chunks.next()).value).toEqual(bytes.slice(2));
    expect((await chunks.next()).done).toBe(true);
    await handle.close();
    expect(await fs.readFile(b)).toEqual(Uint8Array.of(99));
  });

  it('hydrates files from OPFS on demand', async () => {
    const store = new Map<string, Uint8Array>();
    store.set('/deep-student/slots/slotA/vfs_blobs/abc.pdf', new TextEncoder().encode('pdf'));
    const files = fakeFiles(store) as FilesService;
    const r = new MobileLocalRuntime('/deep-student', () => files);
    await r.startHydration();
    expect(r.isHydrated).toBe(true);
    expect(r.readText('/deep-student/slots/slotA/vfs_blobs/abc.pdf')).toBe('pdf');
    expect(r.readDirNames('/deep-student/slots/slotA/vfs_blobs')).toEqual(['abc.pdf']);
  });
});

describe('mobile download handles', () => {
  function download() {
    const disk = new Map<string, Uint8Array>();
    const files = fakeFiles(disk) as FilesService;
    files.writeAtomic = files.writeBytes;
    const tree = new MobileLocalRuntime('/app', () => files);
    return { disk, files, fs: tree.views().providerFiles, path: tree.resolvePath('slots/book.part') };
  }

  it.each(['same', 'edited', 'short read'])('checks a download snapshot before reusing the worker revision (%s)', async mode => {
    const { disk, files, fs, path } = download();
    await (await fs.open(path, 'wx')).close();
    const handle = await fs.open(path, 'r+');
    const original = Uint8Array.of(1, 2), replacement = Uint8Array.of(9, 2);
    await handle.write(original);
    files.openLocalSnapshot = async name => {
      if (mode === 'edited') disk.set(name, replacement);
      const saved = disk.get(name)!;
      return { size: saved.length, modifiedMs: 1, read(start, end = saved.length) {
        return saved.slice(start, mode === 'short read' ? end - 1 : end);
      } };
    };
    if (mode === 'same') {
      await handle.sync();
      await handle.close();
      expect(await fs.readFile(path)).toEqual(original);
    } else {
      await expect(handle.sync()).rejects.toMatchObject({ code: 'ESTALE' });
      await expect(handle.close()).rejects.toMatchObject({ code: 'ESTALE' });
      expect(disk.get(path)).toEqual(mode === 'edited' ? replacement : original);
    }
  });

  it.each([false, true])('rechecks a newly persisted reservation after a transient read error (edited %s)', async edited => {
    const { disk, files, fs, path } = download();
    const stat = files.stat.bind(files);
    let reads = 0;
    files.stat = async name => {
      if (name === path && ++reads === 1) {
        if (edited) disk.set(path, Uint8Array.of(9));
        throw Object.assign(new Error('temporarily unavailable'), { code: 'EIO' });
      }
      return stat(name);
    };
    if (edited) {
      await expect(fs.open(path, 'wx')).rejects.toMatchObject({ code: 'ESTALE' });
      expect(disk.get(path)).toEqual(Uint8Array.of(9));
    } else {
      const handle = await fs.open(path, 'wx');
      await handle.close();
      expect(disk.get(path)).toEqual(new Uint8Array());
      expect(reads).toBe(2);
      await fs.rm(path);
      expect(disk.has(path)).toBe(false);
    }
  });

  it('reserves the physical entry even if the worker did not index it', async () => {
    const { disk, fs, path } = download();
    const note = Uint8Array.of(8, 9);
    disk.set(path, note);
    await expect(fs.open(path, 'wx')).rejects.toMatchObject({ code: 'EEXIST' });
    expect(disk.get(path)).toBe(note);
    disk.delete(path);
    await (await fs.open(path, 'wx')).close();
    expect(disk.get(path)).toEqual(new Uint8Array());
  });

  it.each(['remove', 'write', 'rename'])('refuses to %s a replaced physical download with a stale worker view', async action => {
    const { disk, fs, path } = download();
    const target = path + '.target';
    await fs.writeFile(target, Uint8Array.of(5));
    await (await fs.open(path, 'wx')).close();
    if (action !== 'remove') await fs.writeFile(path, Uint8Array.of(1, 2));
    const handle = action === 'write' ? await fs.open(path, 'r+') : undefined;
    await handle?.write(Uint8Array.of(3, 4));
    const note = Uint8Array.of(8, 9);
    disk.set(path, note);
    const operation = handle ? handle.close() : action === 'remove' ? fs.rm(path) : fs.rename(path, target);
    await expect(operation).rejects.toMatchObject({ code: 'ESTALE' });
    expect(disk.get(path)).toBe(note);
    expect(disk.get(target)).toEqual(Uint8Array.of(5));
    expect(await fs.readFile(target)).toEqual(Uint8Array.of(5));
  });

  it('keeps a reservation stable through close and opens only existing files for update', async () => {
    const { disk, fs, path } = download();
    await expect(fs.open(path, 'r+')).rejects.toMatchObject({ code: 'ENOENT' });
    const reserved = await fs.open(path, 'wx');
    const { revision } = await reserved.stat();
    await reserved.close();
    expect(typeof revision).toBe('symbol');
    expect((await fs.lstat(path)).revision).toBe(revision);
    const saved = disk.get(path);
    expect(saved).toEqual(new Uint8Array());
    const opened = await fs.open(path, 'r+');
    expect((await opened.stat()).revision).toBe(revision);
    await opened.close();
    expect(disk.get(path)).toBe(saved);
  });

  it('resumes at the verified offset and restarts only on explicit truncation', async () => {
    const { disk, fs, path } = download();
    await fs.writeFile(path, Uint8Array.of(1, 2));
    const { revision } = await fs.stat(path);
    const handle = await fs.open(path, 'r+');
    expect(await handle.stat()).toMatchObject({ size: 2, revision });
    await handle.write(Uint8Array.of(0, 3, 4), 1, 2, 2);
    const appended = await handle.stat();
    expect(appended.revision).not.toBe(revision);
    expect((await fs.lstat(path)).revision).toBe(appended.revision);
    await handle.sync();
    expect(disk.get(path)).toEqual(Uint8Array.of(1, 2, 3, 4));
    expect((await fs.stat(path)).revision).toBe(appended.revision);
    await handle.truncate!(0);
    expect((await handle.stat()).size).toBe(0);
    await handle.writeFile(Uint8Array.of(9));
    const restarted = await handle.stat();
    await handle.close();
    expect((await fs.stat(path)).revision).toBe(restarted.revision);
    expect(disk.get(path)).toEqual(Uint8Array.of(9));
  });

  it('restores only the persisted prefix when sync and close both fail', async () => {
    const { disk, files, fs, path } = download();
    const prefix = Uint8Array.of(1, 2);
    await fs.writeFile(path, prefix);
    const saved = await fs.stat(path);
    const handle = await fs.open(path, 'r+');
    await handle.write(Uint8Array.of(3), 0, 1, 2);
    files.writeAtomic = async () => { throw new Error('disk full'); };
    await expect(handle.sync()).rejects.toThrow('disk full');
    await expect(handle.close()).rejects.toThrow('disk full');
    expect((await fs.stat(path)).revision).toBe(saved.revision);
    expect(await fs.readFile(path)).toEqual(prefix);
    expect(disk.get(path)).toEqual(prefix);
    files.writeAtomic = files.writeBytes;
    const retry = await fs.open(path, 'r+');
    await retry.write(Uint8Array.of(4), 0, 1, 2);
    await retry.close();
    expect(disk.get(path)).toEqual(Uint8Array.of(1, 2, 4));
  });

  it('keeps the opened revision and refuses to modify a same-size replacement', async () => {
    const { disk, fs, path } = download();
    await fs.writeFile(path, Uint8Array.of(1, 2));
    const reader = await fs.open(path, 'r');
    const handle = await fs.open(path, 'r+');
    const { revision } = await fs.lstat(path);
    await fs.writeFile(path, Uint8Array.of(8, 9));
    const replacement = await fs.stat(path);
    const saved = disk.get(path);
    expect(replacement.revision).not.toBe(revision);
    expect((await reader.stat()).revision).toBe(revision);
    expect((await handle.stat()).revision).toBe(revision);
    await reader.close();
    await expect(handle.truncate!(0)).rejects.toMatchObject({ code: 'ESTALE' });
    await expect(handle.write(Uint8Array.of(7), 0, 1, 2)).rejects.toMatchObject({ code: 'ESTALE' });
    await handle.close();
    expect((await fs.stat(path)).revision).toBe(replacement.revision);
    expect(await fs.readFile(path)).toEqual(Uint8Array.of(8, 9));
    expect(disk.get(path)).toBe(saved);
  });

  it('checks the opened version again when a queued flush runs', async () => {
    const { disk, fs, path } = download();
    const handle = await fs.open(path, 'wx');
    await handle.writeFile(Uint8Array.of(1, 2));
    const replacing = fs.writeFile(path, Uint8Array.of(8, 9));
    const flushing = handle.sync();
    await replacing;
    const saved = disk.get(path);
    await expect(flushing).rejects.toMatchObject({ code: 'ESTALE' });
    await expect(handle.close()).rejects.toMatchObject({ code: 'ESTALE' });
    expect(await fs.readFile(path)).toEqual(Uint8Array.of(8, 9));
    expect(disk.get(path)).toBe(saved);
    expect(disk.get(path)).toEqual(Uint8Array.of(8, 9));
  });
});

describe('mobile Anki media durability', () => {
  it('waits for the final APKG name before handing the file to the system picker', async () => {
    const disk = new Map<string, Uint8Array>();
    const service = fakeFiles(disk) as FilesService;
    service.writeAtomic = service.writeBytes;
    const target = '/deep-student/tmp/dialog-saves/deck.apkg';
    const bytes = Uint8Array.of(80, 75, 3, 4);
    const { anki } = new MobileLocalRuntime('/deep-student', () => service).views();
    anki.writeBytes(target + '.tmp', bytes);
    anki.rename(target + '.tmp', target);
    await anki.persistFile!(target);
    expect(disk.get(target)).toEqual(bytes);
    expect(disk.has(target + '.tmp')).toBe(false);
  });

  it.each(['writeAtomic', 'rename'] as const)('reports an APKG %s failure to the exporting caller', async operation => {
    const disk = new Map<string, Uint8Array>();
    const service = fakeFiles(disk) as FilesService;
    service.writeAtomic = service.writeBytes;
    service[operation] = async () => { throw new Error(operation + ' failed'); };
    const target = '/deep-student/tmp/dialog-saves/deck.apkg';
    const { anki } = new MobileLocalRuntime('/deep-student', () => service).views();
    anki.writeBytes(target + '.tmp', Uint8Array.of(80, 75));
    anki.rename(target + '.tmp', target);
    await expect(anki.persistFile!(target)).rejects.toThrow(operation + ' failed');
    expect(disk.has(target)).toBe(false);
  });

  it('waits for exclusive persistence before releasing the in-memory copy', async () => {
    const path = '/deep-student/anki_media/picture.png';
    const disk = new Map<string, Uint8Array>();
    const service = fakeFiles(disk) as FilesService;
    const writes: string[] = [];
    service.writeBytes = async (target, data, opts) => {
      expect(opts?.exclusive).toBe(true);
      writes.push(target);
      disk.set(target, data.slice());
    };
    service.openLocalSnapshot = async target => {
      const data = disk.get(target)!;
      return { size: data.length, modifiedMs: 15, read: (start, end) => data.slice(start, end) };
    };
    const tree = new MobileLocalRuntime('/deep-student', () => service);
    const { anki } = tree.views();
    const bytes = Uint8Array.of(1, 2, 3);
    anki.writeBytes(path, bytes, { exclusive: true });
    bytes.fill(0);
    await anki.persistFile!(path);
    expect([...disk.get(path)!]).toEqual([1, 2, 3]);
    expect(anki.readBytes(path)).toEqual(disk.get(path));
    expect(tree.statShape(path).mtimeMs).toBe(15);
    expect(writes).toEqual([path]);
    expect(() => anki.writeBytes(path, bytes, { exclusive: true })).toThrow();
  });

  it('does not unlink a pre-existing disk file if exclusive creation fails during import', async () => {
    const path = '/deep-student/anki_media/existing.png';
    const disk = new Map([[path, Uint8Array.of(77)]]);
    const service = fakeFiles(disk) as FilesService;
    service.writeBytes = async () => { throw new Error('already exists'); };
    const tree = new MobileLocalRuntime('/deep-student', () => service);
    const { anki, flushPending } = tree.views();
    anki.writeBytes(path, Uint8Array.of(22), { exclusive: true });
    await expect(anki.persistFile!(path)).rejects.toThrow('already exists');
    anki.remove(path);
    await flushPending();
    expect(anki.exists(path)).toBe(false);
    expect(disk.get(path)).toEqual(Uint8Array.of(77));
  });
});

describe('mobile note archives', () => {
  it('opens a picker file created after startup for both preview and import without scanning tmp', async () => {
    const disk = new Map<string, Uint8Array>();
    const files = fakeFiles(disk) as FilesService;
    const tree = new MobileLocalRuntime('/deep-student', () => files);
    const { notes, qbank } = tree.views();
    await tree.startHydration();
    const pick = '/deep-student/tmp/dialog-picks/a/';
    const other = '/deep-student/recovery/private.zip';
    disk.set(pick + '笔记.md', Uint8Array.of(1));
    disk.set(pick + '题目.csv', Uint8Array.of(2));
    disk.set(other, Uint8Array.of(3));
    await notes.preparePickedFile!(pick + '笔记.md');
    expect(notes.readBytes(pick + '笔记.md')).toEqual(Uint8Array.of(1));
    expect(qbank.exists(pick + '题目.csv')).toBe(false);
    await qbank.preparePickedFile!(pick + '题目.csv');
    expect(qbank.readFile(pick + '题目.csv')).toEqual(Uint8Array.of(2));
    await qbank.preparePickedFile!(pick + '../../../recovery/private.zip');
    expect(notes.exists(other)).toBe(false);
  });

  it('opens only the requested export after restart and leaves other directories alone', async () => {
    const zip = '/deep-student/exports/笔记.zip';
    const second = '/deep-student/exports/older.zip';
    const other = '/deep-student/recovery/other.zip';
    const disk = new Map([[zip, Uint8Array.of(1)], [second, Uint8Array.of(2)], [other, Uint8Array.of(3)]]);
    const service = fakeFiles(disk) as FilesService;
    const opened: string[] = [];
    service.openLocalSnapshot = async path => {
      opened.push(path);
      const data = disk.get(path)!;
      return { size: data.length, modifiedMs: 10, read: (start, end) => data.slice(start, end) };
    };
    const tree = new MobileLocalRuntime('/deep-student', () => service);
    await tree.startHydration();
    expect(opened).toEqual([]);
    const { notes } = tree.views();
    await notes.prepareArchive!(zip);
    await notes.prepareArchive!('exports/../recovery/other.zip');
    expect(opened).toEqual([zip]);
    expect(notes.readBytes(zip)).toEqual(disk.get(zip));
    expect(notes.exists(second)).toBe(false);
    expect(notes.exists(other)).toBe(false);
  });

  it('reports failed image and ZIP writes and preserves pre-existing data', async () => {
    const image = '/deep-student/notes_assets/figure.png';
    const zip = '/deep-student/exports/old.zip';
    const disk = new Map([[image, Uint8Array.of(1)], [zip, Uint8Array.of(2)]]);
    const files = fakeFiles(disk) as FilesService;
    files.stat = async path => ({ kind: 'file', size: disk.get(path)!.length, modifiedMs: 1, createdMs: null, unixMode: null });
    files.writeAtomic = async () => { throw new Error('disk full'); };
    files.writeBytes = async () => { throw new Error('file already exists'); };
    const { notes } = new MobileLocalRuntime('/deep-student', () => files).views();
    notes.writeBytes(image, Uint8Array.of(3), { exclusive: true });
    await expect(notes.ensureAssetPersisted!(image)).rejects.toThrow('file already exists');
    expect(notes.exists(image)).toBe(false);
    await notes.prepareArchive!(zip);
    await expect(notes.writeDurableFile!(zip, Uint8Array.of(4))).rejects.toThrow('disk full');
    expect(notes.readBytes(zip)).toEqual(Uint8Array.of(2));
    expect(disk.get(image)).toEqual(Uint8Array.of(1));
    expect(disk.get(zip)).toEqual(Uint8Array.of(2));
  });
});

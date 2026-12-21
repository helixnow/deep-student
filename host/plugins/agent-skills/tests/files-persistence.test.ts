import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import type { FilesService } from '../../../platform/files/api.ts';
import { createOpfsFiles, mobileRoots } from '../../../platform/files/opfs.ts';
import { createFakeOpfs } from '../../../platform/files/tests/__fixtures__/fake-opfs.ts';
import plugin from '../index.ts';
import mobilePlugin from '../mobile.ts';
import type { SkillFileContent } from '../api.ts';
import { memorySettings, unavailableStorage } from './platform-stubs.ts';

const basePath = '~/.deep-student/skills';
const original = '---\nname: Twin\ndescription: Demo\n---\n\n原文';
const hosts: TestHost[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (hosts.length) await hosts.pop()!.dispose();
});

async function start(root: string, files?: FilesService) {
  const host = await createTestHost({
    plugins: [files ? mobilePlugin : plugin],
    app: { dataDir: root },
    provide: {
      paths: { appDataDir: root, os: { home: root, data: root, temp: root } },
      settings: memorySettings(), storage: unavailableStorage(),
      ...(files ? { files } : {}),
    },
  });
  hosts.push(host);
  return host;
}

async function desktop() {
  // Let the fixture own just one temporary directory shared by independent runtimes.
  const owner = await createTestHost();
  hosts.push(owner);
  return start(fs.realpathSync(owner.app.dataDir));
}

function create(host: TestHost, content = original, base = basePath) {
  return host.invoke<SkillFileContent>('skill_create', { basePath: base, skillId: 'demo', content });
}

function read(host: TestHost, file: string) {
  return host.invoke<SkillFileContent>('skill_read_file', { path: file });
}

function update(host: TestHost, file: string, content: string) {
  return host.invoke<SkillFileContent>('skill_update', { path: file, content });
}

// Pause the real filesystem at the flush of a single write. Other saves run normally.
function onFlush(action: () => Promise<void>) {
  const open = fs.promises.open;
  vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
    const handle = await open(...args);
    const sync = handle.sync.bind(handle);
    vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
      await action();
      await sync();
    });
    return handle;
  });
}

it.each(['desktop', 'mobile'])('rejects a stale editor before staging a %s write', async platform => {
  const root = '/deep-student';
  const files = platform === 'mobile'
    ? createOpfsFiles({ root: createFakeOpfs({ withoutFileMove: true }), roots: mobileRoots(root) })
    : undefined;
  const a = files ? await start(root, files) : await desktop();
  const b = await start(a.app.dataDir, files);
  const { path } = await create(a, '\uFEFF' + original.replaceAll('\n', '\r\n'));
  const before = await read(a, path);
  const other = before.content.replace('原文', '后写');
  await update(b, path, other);
  const save = (expectedContent: string, content = 'draft') =>
    a.invoke('skill_update', { path, expectedContent, content });
  await expect(save(before.content)).rejects.toContain('SKILL_FILE_CHANGED');
  await expect(save(other.slice(1))).rejects.toContain('SKILL_FILE_CHANGED');
  expect((await read(b, path)).content).toBe(other);
  await save(other, '');
  await expect(save(other)).rejects.toContain('SKILL_FILE_CHANGED');
  await save('');
  expect((await read(b, path)).content).toBe('draft');
});

describe('desktop skill persistence', () => {
  it('preserves the old version on a failed flush and allows retry after a failed create', async () => {
    const host = await desktop();
    const fail = async () => { throw new Error('out of space'); };
    onFlush(fail);
    await expect(create(host)).rejects.toContain('out of space');
    expect(await host.invoke('skill_list_directories', { path: basePath })).toEqual([]);
    const saved = await create(host);
    onFlush(fail);
    await expect(update(host, saved.path, 'replacement')).rejects.toContain('out of space');
    const cold = await start(host.app.dataDir);
    expect(await read(cold, saved.path)).toEqual(saved);
    expect(fs.readdirSync(path.dirname(saved.path))).toEqual(['SKILL.md']);
    expect(await update(cold, saved.path, 'retry')).toEqual({ path: saved.path, content: 'retry' });
  });

  it('keeps both the competing save and a sidecar edit when a delayed longer save arrives last', async () => {
    const a = await desktop();
    const b = await start(a.app.dataDir);
    const saved = await create(a);
    const twin = await create(b, original, path.join(a.app.dataDir, '.skills'));
    const dir = path.dirname(saved.path);
    const sidecar = path.join(dir, 'asset.bin');
    fs.writeFileSync(sidecar, 'before');
    const winner = original.replace('Twin', '另一个名称');
    onFlush(async () => {
      expect(await read(b, saved.path)).toEqual(saved);
      fs.writeFileSync(sidecar, Uint8Array.of(0, 255, 42));
      await update(b, saved.path, winner);
    });
    await expect(update(a, saved.path, original + 'a'.repeat(1_400_000))).rejects.toContain('changed');
    const cold = await start(a.app.dataDir);
    expect(await read(cold, saved.path)).toEqual({ path: saved.path, content: winner });
    expect(await read(cold, twin.path)).toEqual(twin);
    expect(fs.readFileSync(sidecar)).toEqual(Buffer.from([0, 255, 42]));
    expect(fs.readdirSync(dir).sort()).toEqual(['SKILL.md', 'asset.bin']);
  });

  it('never lists an unfinished skill or mistakes a staged write for a package asset', async () => {
    const a = await desktop();
    const b = await start(a.app.dataDir);
    onFlush(async () => {
      expect(await b.invoke('skill_list_directories', { path: basePath })).toEqual([]);
    });
    const { path: file } = await create(a);
    const dir = path.dirname(file);
    fs.writeFileSync(path.join(dir, '.tmpAbC123'), 'asset');
    const assets = await b.invoke('skill_list_package_files', { path: dir });
    expect(assets).toContainEqual({ path: '.tmpAbC123', size: 5 });
    onFlush(async () => {
      expect(await b.invoke('skill_list_package_files', { path: dir })).toEqual(assets);
    });
    await update(a, file, 'shorter');
    expect(fs.readdirSync(dir).sort()).toEqual(['.tmpAbC123', 'SKILL.md']);
  });

  it.each(['rename', 'replace', 'edit'])('rejects an in-flight %s without recreating or overwriting the target', async change => {
    const host = await desktop();
    const { path: file } = await create(host);
    const pending = host.startInvoke('skill_update', { path: file, content: 'late save' });
    if (change !== 'edit') fs.renameSync(file, file + '.moved');
    if (change !== 'rename') fs.writeFileSync(file, 'external edit');
    await expect(pending.result).rejects.toContain('changed');
    if (change !== 'edit') expect(fs.readFileSync(file + '.moved', 'utf8')).toBe(original);
    if (change === 'rename') expect(fs.existsSync(file)).toBe(false);
    else expect((await read(host, file)).content).toBe('external edit');
  });

  it('does not carry an uncommitted draft into a renamed package or write to its replacement', async () => {
    const host = await desktop();
    const saved = await create(host);
    const dir = path.dirname(saved.path);
    const moved = dir + '-moved';
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep');
    onFlush(async () => {
      fs.renameSync(dir, moved);
      await create(host, 'new package');
    });
    await expect(update(host, saved.path, 'draft')).rejects.toContain('changed');
    expect(fs.readdirSync(moved).sort()).toEqual(['SKILL.md', 'notes.txt']);
    expect(fs.readFileSync(path.join(moved, 'SKILL.md'), 'utf8')).toBe(original);
    expect((await read(host, saved.path)).content).toBe('new package');
  });

  it('does not replace a package created by a competing command during the first flush', async () => {
    const a = await desktop();
    const b = await start(a.app.dataDir);
    onFlush(async () => { await create(b, 'first complete'); });
    await expect(create(a)).rejects.toContain('already exists');
    const base = path.join(a.app.dataDir, '.deep-student', 'skills');
    expect(fs.readdirSync(base)).toEqual(['demo']);
    expect((await read(a, path.join(base, 'demo', 'SKILL.md'))).content).toBe('first complete');
  });

  it.skipIf(process.platform === 'win32')('updates a linked skill in place without replacing the link or changing its target mode', async () => {
    const host = await desktop();
    const { path: file } = await create(host);
    const link = path.join(path.dirname(file), 'alias.md');
    fs.symlinkSync(file, link);
    fs.chmodSync(file, 0o640);
    const pending = host.startInvoke('skill_update', { path: link, content: 'after reload' });
    pending.abandon('reloaded');
    expect(await pending.result).toEqual({ path: link, content: 'after reload' });
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    expect((await read(host, file)).content).toBe('after reload');
  });
});

describe('mobile skill persistence', () => {
  const root = '/deep-student';

  it('keeps older engines able to shorten an imported file above the editor write limit', async () => {
    const files = createOpfsFiles({ root: createFakeOpfs({ withoutFileMove: true }), roots: mobileRoots(root) });
    const host = await start(root, files);
    const file = root + '/skills/imported/SKILL.md';
    await files.writeText(file, original + 'x'.repeat(2 * 1024 * 1024), { createParents: true });
    await update(host, file, 'shortened');
    expect(await files.readText(file)).toBe('shortened');
  });

  it.each(['write', 'sync'])('restores old bytes after a partial %s failure and releases the OPFS handle', async point => {
    const files = createOpfsFiles({ root: createFakeOpfs(), roots: mobileRoots(root) });
    const host = await start(root, files);
    const saved = await create(host);
    const open = files.openFile.bind(files);
    vi.spyOn(files, 'openFile').mockImplementationOnce(async (...args) => {
      const file = await open(...args);
      const write = file.write.bind(file);
      if (point === 'write') {
        vi.spyOn(file, 'write').mockImplementationOnce(async (bytes, position) => {
          await write(bytes.subarray(0, 2), position);
          throw new Error('interrupted write');
        });
      } else vi.spyOn(file, 'sync').mockRejectedValueOnce(new Error('interrupted sync'));
      return file;
    });
    await expect(update(host, saved.path, 'short')).rejects.toContain('interrupted ' + point);
    expect(await read(host, saved.path)).toEqual(saved);
    await update(host, saved.path, 'retry');
    expect(await files.readText(saved.path)).toBe('retry');
  });

  it.each([false, true])('keeps the original on quota failure and retries a failed create (withoutFileMove=%s)', async withoutFileMove => {
    const files = createOpfsFiles({ root: createFakeOpfs({ quotaBytes: 96, withoutFileMove }), roots: mobileRoots(root) });
    const host = await start(root, files);
    const large = original.repeat(3);
    await expect(create(host, large)).rejects.toContain('No space');
    expect(await host.invoke('skill_list_directories', { path: basePath })).toEqual([]);
    const saved = await create(host);
    await expect(update(host, saved.path, large)).rejects.toContain('No space');
    const cold = await start(root, files);
    expect(await read(cold, saved.path)).toEqual(saved);
    expect(await update(cold, saved.path, '短')).toEqual({ path: saved.path, content: '短' });
    expect((await read(host, saved.path)).content).toBe('短');
    expect((await files.readDir(root + '/skills/demo')).map(entry => entry.name)).toEqual(['SKILL.md']);
  });
});

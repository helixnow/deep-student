import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { tempRoot } from '../src/runtime-roots.ts';
import { LocalShellExecuteExecutor, boundedPipeOutput, drainBounded, finishDrainTask } from '../src/tools/shell-execute.ts';
import { createOutputRestorer, SpillStore, type SpillLocator } from '../src/tools/shell-execute/spill-store.ts';
import { collectExpiredOutputSnapshots, openOutputSnapshot } from '../src/tools/shell-execute/snapshots.ts';
import { WorkspaceFsExecutor } from '../src/tools/workspace-fs.ts';
import { memorySettings } from './support.ts';

let dataDir: string;
const sessionId = 'study';
const settings = memorySettings();
const root = () => tempRoot(dataDir, sessionId, true).path;
const locate = (spill: SpillLocator) => path.join(root(), spill.path);
beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-output-')); });
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

it('retains shell diagnostics, stores both complete pipes and supports session-isolated workspace reads', async () => {
  const shell = new LocalShellExecuteExecutor();
  const command = process.platform === 'win32'
    ? "Write-Output ('a' * 3000 + 'end'); [Console]::Error.WriteLine('b' * 3000 + 'failure'); exit 1"
    : "printf '%03000dend' 0; printf '%03000dfailure' 0 >&2; exit 1";
  const result = await shell.execute({ name: 'builtin-local_shell_execute', id: 'shell',
    arguments: { command, cwd: root(), max_output_bytes: 1024, track_file_changes: false } },
  { sessionId, dataDir, settings, authority: ['craft', 'full_access'], shellGuardApproved: true });
  const output = result.output as { stdout: string; stderr: string; stdout_spill: SpillLocator; stderr_spill: SpillLocator };
  expect(result.success).toBe(false);
  expect(output.stdout).toContain('end');
  expect(output.stderr).toContain('failure');
  expect(output.stderr).toContain('bytes omitted');
  expect(result.error).toContain('failure');
  for (const [locator, ending] of [[output.stdout_spill, 'end'], [output.stderr_spill, 'failure']] as const) {
    expect(locator.root_id).toBe('temp');
    expect(locator.bytes).toBeGreaterThanOrEqual(3000);
    expect(result.error).toContain(locator.path);
    expect(JSON.stringify(locator)).not.toContain(dataDir);
    const file = locate(locator);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
    const read = (id: string) => new WorkspaceFsExecutor().execute({ name: 'builtin-workspace_file_read',
      id: 'read', arguments: { root_id: locator.root_id, path: locator.path } }, { dataDir, settings, sessionId: id });
    expect((await read('another')).success).toBe(false);
    const content = ((await read(sessionId)).output as { content: string }).content;
    expect(content.trimEnd().endsWith(ending)).toBe(true);
    expect(content).toBe(fs.readFileSync(file, 'utf8'));
    expect(Buffer.byteLength(content)).toBe(locator.bytes);
  }
});

it('uses the file hash from the previous page and rejects a replacement between reads', async () => {
  const store = new SpillStore(dataDir, sessionId);
  const locator = await store.save('a'.repeat(40_000), new AbortController().signal);
  expect(locator.hint).toContain('expected_hash');
  const read = (offset: number, hash?: string) => new WorkspaceFsExecutor().execute({
    name: 'builtin-workspace_file_read', id: 'read',
    arguments: { root_id: locator.root_id, path: locator.path, offset, ...(hash ? { expected_hash: hash } : {}) },
  }, { dataDir, settings, sessionId });
  const first = await read(0);
  expect(first.success).toBe(true);
  const page = first.output as { sha256: string; next_offset: number; eof: boolean };
  expect(page.eof).toBe(false);
  expect(page.next_offset).toBeGreaterThan(0);
  expect(page.sha256).toMatch(/^[0-9a-f]{64}$/);
  const rest = await read(page.next_offset, page.sha256);
  expect(rest.success).toBe(true);
  expect(rest.output).toMatchObject({ sha256: page.sha256, eof: true });
  const file = locate(locator);
  // Even when the requested page is identical, the full file must still match.
  fs.writeFileSync(file + '.new', 'b' + 'a'.repeat(39_999), { mode: 0o600 });
  fs.renameSync(file + '.new', file);
  const replaced = await read(page.next_offset, page.sha256);
  expect(replaced.success).toBe(false);
  expect(replaced.error).toContain('expected_hash');
  const fresh = await read(0);
  expect(fresh.success).toBe(true);
  expect((fresh.output as { sha256: string }).sha256).not.toBe(page.sha256);
});

it('spills only after overflow, including a partial UTF-8 prefix and the last chunk', async () => {
  const source = Buffer.from('Hello😀!'.repeat(500) + '💡');
  const small = boundedPipeOutput();
  async function* all() { yield source; }
  await drainBounded(all(), small, source.length, new SpillStore(dataDir, sessionId)).promise;
  expect(small.visible).toEqual(source);
  expect(fs.readdirSync(dataDir)).toEqual([]);
  async function* chunks() {
    yield source.subarray(0, 7);
    yield source.subarray(7, 9);
    yield source.subarray(9);
  }
  const capture = boundedPipeOutput();
  await drainBounded(chunks(), capture, 13, new SpillStore(dataDir, sessionId)).promise;
  expect(capture.visible.toString()).not.toContain('�');
  expect(capture.visible.toString()).toContain('💡');
  expect(fs.readFileSync(locate(capture.spill!))).toEqual(source);
});

it('offers readable text and preserves original bytes when split UTF-8 sequences are invalid', async () => {
  for (const end of [[0x41, 0xff], []]) {
    const prefix = Buffer.from('x'.repeat(1100) + '💡');
    const incomplete = Buffer.from([0xe2, 0x82]);
    const bytes = Buffer.concat([prefix, incomplete, Buffer.from(end)]);
    async function* stream() {
      yield prefix;
      yield incomplete.subarray(0, 1);
      yield incomplete.subarray(1);
      yield Buffer.from(end);
    }
    const capture = boundedPipeOutput();
    await drainBounded(stream(), capture, 1024, new SpillStore(dataDir, sessionId)).promise;
    const locator = capture.spill!;
    expect(locator.hint).toContain('Invalid UTF-8');
    const restore = createOutputRestorer(dataDir);
    expect(await restore(sessionId, locator)).toEqual(locator);
    expect(await restore('branch', locator)).toBeNull();
    expect(await restore('branch', locator, { text: 'preview', blockId: 'copied', recordedAt: Date.now() })).toBeNull();
    expect(fs.readFileSync(path.join(root(), locator.raw!.path))).toEqual(bytes);
    expect(locator.raw?.bytes).toBe(bytes.length);
    const page = await new WorkspaceFsExecutor().execute({ name: 'builtin-workspace_file_read', id: 'read',
      arguments: { root_id: locator.root_id, path: locator.path } }, { dataDir, settings, sessionId });
    expect(page.success).toBe(true);
    expect(page.output).toMatchObject({ content: bytes.toString('utf8'), eof: true });
  }
});

it('splits large output at full code points across writes and removes interrupted writes', async () => {
  const store = new SpillStore(dataDir, sessionId);
  const start = 'x'.repeat(8 * 1024 * 1024 - 1);
  const end = Buffer.from('😀done');
  await store.write(Buffer.from(start));
  for (const byte of end) await store.write(Uint8Array.of(byte));
  const spill = await store.finish();
  expect(spill.parts).toBe(2);
  expect(fs.readFileSync(locate(spill), 'utf8')).toBe(start + '😀');
  expect(fs.readFileSync(locate(spill).replace('.1.txt', '.2.txt'), 'utf8')).toBe('done');

  const directory = path.dirname(locate(spill));
  const files = fs.readdirSync(directory);
  async function* broken() {
    yield Buffer.alloc(16_384, 97);
    throw new Error('pipe closed early');
  }
  const partial = boundedPipeOutput();
  const status = await finishDrainTask(drainBounded(broken(), partial, 1024, new SpillStore(dataDir, sessionId)), 'stdout');
  expect(status).toContain('pipe closed early');
  expect(partial.spill).toBeUndefined();
  expect(fs.readdirSync(directory)).toEqual(files);
});

it('removes a partial file on cancellation but still drains the diagnostic tail', async () => {
  const controller = new AbortController();
  async function* stream() {
    yield Buffer.alloc(4096, 97);
    controller.abort();
    yield Buffer.from('cancelled');
  }
  const capture = boundedPipeOutput();
  await drainBounded(stream(), capture, 1024, new SpillStore(dataDir, sessionId), controller.signal).promise;
  expect(capture.visible.toString().endsWith('cancelled')).toBe(true);
  expect(capture.spill).toBeUndefined();
  expect(fs.readdirSync(path.join(root(), 'tool-output'))).toEqual([]);
});

it('refuses an occupied target and redirected directory without touching the other file', async () => {
  const directory = path.join(root(), 'tool-output');
  fs.mkdirSync(directory, { mode: 0o700 });
  const id = crypto.randomUUID();
  const target = path.join(directory, `${id}.1.txt`);
  const other = path.join(dataDir, 'other.txt');
  fs.writeFileSync(other, 'untouched');
  if (process.platform === 'win32') fs.linkSync(other, target);
  else fs.symlinkSync(other, target);
  await expect(openOutputSnapshot(dataDir, sessionId, id, 1)).rejects.toMatchObject({ code: 'EEXIST' });
  expect(fs.readFileSync(other, 'utf8')).toBe('untouched');
  fs.rmSync(directory, { recursive: true });
  const outside = path.join(dataDir, 'outside');
  fs.mkdirSync(outside, { mode: 0o700 });
  fs.symlinkSync(outside, directory, 'junction');
  const capture = boundedPipeOutput();
  async function* source() { yield Buffer.from('prefix and diagnostic'); }
  await drainBounded(source(), capture, 8, new SpillStore(dataDir, sessionId)).promise;
  expect(capture.visible.toString()).toBe('prefstic');
  expect(capture.spill).toBeUndefined();
  expect(fs.readdirSync(outside)).toEqual([]);
});

it('startup cleanup only removes expired generated files in real session directories', async () => {
  const save = () => new SpillStore(dataDir, sessionId).save('value', new AbortController().signal);
  const old = locate(await save());
  const recent = locate(await save());
  const unrelated = path.join(path.dirname(old), 'user.txt');
  fs.writeFileSync(unrelated, 'keep');
  const checksum = old.replace(/\.1\.txt$/, '.sha256');
  fs.utimesSync(checksum, 0, 0);
  fs.utimesSync(old, 0, 0);
  fs.utimesSync(unrelated, 0, 0);
  await collectExpiredOutputSnapshots(dataDir);
  expect(fs.existsSync(old)).toBe(false);
  expect(fs.existsSync(checksum)).toBe(false);
  expect(fs.existsSync(recent)).toBe(true);
  expect(fs.existsSync(unrelated)).toBe(true);
});

it('validates owned parts without renewing them and coalesces branch copies across readers', async () => {
  const restore = createOutputRestorer(dataDir);
  const text = JSON.stringify({ value: '📒'.repeat(20_000) });
  const controller = new AbortController();
  const locator = await new SpillStore(dataDir, sessionId).save(text, controller.signal);
  const recordedAt = Date.now() - 60_000;
  const copy = { text, blockId: 'copy', recordedAt };
  expect(await restore(sessionId, locator)).toEqual(locator);
  expect(await restore('branch', locator)).toBeNull();
  for (const invalid of [{ path: '../other' }, { parts: 1e9 }, { root_id: 'other' }, { raw: { path: 'other' } }]) {
    expect(await restore('branch', { ...locator, ...invalid }, copy)).toBeNull();
  }
  expect(await restore('branch', locator, { ...copy, recordedAt: Date.now() - 25 * 3600_000 })).toBeNull();
  controller.abort();
  expect(await restore('branch', locator, copy, controller.signal)).toBeNull();
  const branch = tempRoot(dataDir, 'branch', true).path;
  expect(fs.existsSync(path.join(branch, 'tool-output'))).toBe(false);
  const copies = await Promise.all(Array.from({ length: 6 }, () => restore('branch', locator, copy)));
  const first = copies[0]!;
  expect(first.path).not.toBe(locator.path);
  expect(copies.every(item => item?.path === first.path)).toBe(true);
  expect(await createOutputRestorer(dataDir)('branch', locator, copy)).toEqual(first);
  const file = path.join(branch, first.path);
  expect(fs.readdirSync(path.dirname(file))).toHaveLength(1);
  expect(fs.readFileSync(file, 'utf8')).toBe(text);
  expect(Math.abs(fs.statSync(file).mtimeMs - recordedAt)).toBeLessThan(2000);
  fs.unlinkSync(locate(locator));
  expect(await restore(sessionId, locator)).toBeNull();
  expect(await restore('branch', locator, copy)).toEqual(first);
  fs.truncateSync(file, 16);
  expect(await restore('branch', locator, copy)).toBeNull();
  expect(fs.statSync(file).size).toBe(16);
});

it('does not republish an edited file or overwrite it from a branch receipt', async () => {
  const text = JSON.stringify({ result: 'X'.repeat(100_000) });
  const saved = await new SpillStore(dataDir, sessionId).save(text, new AbortController().signal);
  const copy = { text, blockId: 'copied', recordedAt: Date.now() };
  const original = locate(saved);
  const checksum = original.replace(/\.1\.txt$/, '.sha256');
  expect(fs.readFileSync(checksum, 'utf8')).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(saved)).not.toContain(fs.readFileSync(checksum, 'utf8'));
  const branch = await createOutputRestorer(dataDir)('branch', saved, copy);
  const copied = path.join(tempRoot(dataDir, 'branch', false).path, branch!.path);
  for (const [id, file] of [[sessionId, original], ['branch', copied]] as const) {
    const originalTime = fs.statSync(file).mtime;
    for (const edited of [text.replace('X', 'Y'), text + '!', text.slice(1)]) {
      fs.writeFileSync(file, edited);
      fs.utimesSync(file, originalTime, originalTime);
      expect(await createOutputRestorer(dataDir)(id, saved, id === sessionId ? undefined : copy)).toBeNull();
      expect(fs.readFileSync(file, 'utf8')).toBe(edited);
    }
    fs.writeFileSync(file, text);
  }
  fs.writeFileSync(checksum, '0'.repeat(64));
  expect(await createOutputRestorer(dataDir)(sessionId, saved)).toBeNull();
  fs.unlinkSync(checksum);
  expect(await createOutputRestorer(dataDir)(sessionId, saved)).toBeNull();
  expect(await createOutputRestorer(dataDir)('branch', saved, copy)).toEqual(branch);
});

it('withholds an output if cancellation or a concurrent edit arrives during verification', async () => {
  const restore = createOutputRestorer(dataDir);
  const text = 'a'.repeat(100_000);
  for (const event of ['cancel', 'edit']) {
    const controller = new AbortController();
    const saved = await new SpillStore(dataDir, sessionId).save(text, controller.signal);
    const target = locate(saved);
    const open = fs.promises.open;
    let hit = false;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === target) {
        hit = true;
        if (event === 'cancel') controller.abort();
        else fs.writeFileSync(target, text.replace('a', 'b'));
      }
      return handle;
    });
    try {
      expect(await restore(sessionId, saved, undefined, controller.signal)).toBeNull();
      expect(hit).toBe(true);
      expect(fs.readFileSync(target, 'utf8')).toBe(event === 'cancel' ? text : text.replace('a', 'b'));
    } finally { spy.mockRestore(); }
  }
});

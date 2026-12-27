/**
 * `atomic_write_state_file`（data_space.rs:1571-1595）：临时文件 fsync + persist 后，父目录 fsync 是尽力而为，
 * `File::open` 与 `sync_all` 的错误都被忽略（不支持目录 fsync 的外置盘、网络盘）。替换已经完成，
 * 不能因为目录 fsync 失败就把一次成功的切槽 / 启动写入报成失败。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DataSpace } from '../locations.ts';

let base: string;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-slot-state-write-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

function failDirectorySync(dir: string, failOpen: boolean): { attempts: () => number } {
  const realOpen = fs.openSync, realSync = fs.fsyncSync;
  const dirFds = new Set<number>();
  let attempts = 0;
  vi.spyOn(fs, 'openSync').mockImplementation(((file: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
    if (file === dir) {
      attempts++;
      if (failOpen) throw Object.assign(new Error(`EACCES: permission denied, open '${dir}'`), { code: 'EACCES', errno: -13 });
      const fd = realOpen(file, flags ?? 'r', mode);
      dirFds.add(fd);
      return fd;
    }
    return realOpen(file, flags ?? 'r', mode);
  }) as typeof fs.openSync);
  vi.spyOn(fs, 'fsyncSync').mockImplementation((fd: number) => {
    if (dirFds.has(fd)) throw Object.assign(new Error('EINVAL: invalid argument, fsync'), { code: 'EINVAL', errno: -22 });
    realSync(fd);
  });
  return { attempts: () => attempts };
}

it.skipIf(process.platform === 'win32')('writeState succeeds when the slots directory cannot be fsynced, like Rust', () => {
  const space = new DataSpace(base);
  space.writeState({ active: 'slotA', pending: null });
  const probe = failDirectorySync(space.slotsDir, false);
  expect(() => space.writeState({ active: 'slotA', pending: 'slotB' })).not.toThrow();
  expect(probe.attempts()).toBe(1);
  vi.restoreAllMocks();
  expect(space.readState()).toEqual({ active: 'slotA', pending: 'slotB' });
  expect(fs.readdirSync(space.slotsDir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
});

it.skipIf(process.platform === 'win32')('writeState succeeds when the slots directory cannot be opened for fsync, like Rust', () => {
  const space = new DataSpace(base);
  space.writeState({ active: 'slotA', pending: null });
  const probe = failDirectorySync(space.slotsDir, true);
  expect(() => space.writeState({ active: 'slotB', pending: null })).not.toThrow();
  expect(probe.attempts()).toBe(1);
  vi.restoreAllMocks();
  expect(space.readState()).toEqual({ active: 'slotB', pending: null });
});

const restored = {
  active: 'slotA', pending: 'slotB',
  restore_cutover_pending: {
    target_slot: 'slotB', backup_id: '笔记📚', created_at: '2026-01-02', activation_committed: false,
  },
};

it('completes short writes even when a restore lease spans a multibyte character', () => {
  const space = new DataSpace(base);
  const write = fs.writeSync;
  const writes = vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, data: Uint8Array | string) =>
    write(fd, (typeof data === 'string' ? Buffer.from(data) : data).subarray(0, 2))) as typeof fs.writeSync);
  space.writeState(restored);
  expect(writes.mock.calls.length).toBeGreaterThan(1);
  vi.restoreAllMocks();
  expect(fs.readFileSync(space.statePath, 'utf8')).toEqual(JSON.stringify(restored, null, 2));
  expect(space.readState()).toEqual(restored);
});

it.each(['stall', 'write', 'flush', 'close', 'rename'])('preserves the last complete state on %s failure and allows retry', phase => {
  const space = new DataSpace(base);
  space.writeState(restored);
  const original = fs.readFileSync(space.statePath);
  const next = { active: 'slotB', pending: null };
  const failure = new Error('state update failed');
  const fail = () => { throw failure; };
  if (phase === 'stall') vi.spyOn(fs, 'writeSync').mockReturnValueOnce(0);
  if (phase === 'write') vi.spyOn(fs, 'writeSync').mockImplementationOnce(fail);
  if (phase === 'flush') vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(fail);
  if (phase === 'close') {
    const close = fs.closeSync;
    vi.spyOn(fs, 'closeSync').mockImplementationOnce(fd => { close(fd); fail(); });
  }
  if (phase === 'rename') vi.spyOn(fs, 'renameSync').mockImplementationOnce(fail);
  expect(() => space.writeState(next)).toThrow(phase === 'stall' ? /progress/ : failure);
  vi.restoreAllMocks();
  expect(fs.readFileSync(space.statePath)).toEqual(original);
  expect(fs.readdirSync(space.slotsDir)).toEqual(['state.json']);
  space.writeState(next);
  expect(space.readState()).toEqual(next);
});

it('never unlinks a file it could not create exclusively', () => {
  const space = new DataSpace(base);
  space.writeState(restored);
  const open = fs.openSync;
  let occupied = '';
  vi.spyOn(fs, 'openSync').mockImplementationOnce((file, flags, mode) => {
    occupied = String(file);
    fs.writeFileSync(file, 'existing');
    return open(file, flags, mode);
  });
  expect(() => space.writeState(restored)).toThrow(/EEXIST/);
  vi.restoreAllMocks();
  expect(fs.readFileSync(occupied, 'utf8')).toBe('existing');
  expect(space.readState()).toEqual(restored);
});

it('preserves a write error when closing the failed temporary file also fails', () => {
  const space = new DataSpace(base);
  const close = fs.closeSync;
  const failure = new Error('write failed');
  vi.spyOn(fs, 'writeSync').mockImplementationOnce(() => { throw failure; });
  vi.spyOn(fs, 'closeSync').mockImplementationOnce(fd => {
    close(fd);
    throw new Error('close failed');
  });
  expect(() => space.writeState(restored)).toThrow(failure);
  vi.restoreAllMocks();
  expect(fs.readdirSync(space.slotsDir)).toEqual([]);
});

import { writeDownload } from './local-fs-fixture.ts';
import { Socket } from 'node:net';
import { getEventListeners } from 'node:events';
import { writeFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudStorageError } from '../src/errors.ts';
import { DownloadWriteError } from '../src/fsutil.ts';
import { localFs, setLocalFs } from '../src/local-fs.ts';
import { contentKeyedPartPath, getFileWithOptionalResume, persistDownload, reserveDownloadPart } from '../src/resume.ts';
import { verifiedPublish } from '../src/verified_publish.ts';
import {
  FTP_DATA_TIMEOUT_MS,
  FTP_LIST_MAX_DIRS,
  FtpStorage,
  absolutePath,
  extractStatusCode,
  isMissingDirectoryError,
  isNotFoundError,
  joinPaths,
  parseDosLine,
  parseListEntry,
  parseMlsxLine,
  parsePosixLine,
  splitParentFilename,
  streamToFile,
  transferTimeoutMs,
  withRetry,
} from '../src/ftp.ts';
import { clearCancelToken, isTerminalTransferError, ensureDeclaredLenWithinBudget, MEMORY_GET_DEFAULT_BUDGET_BYTES, setCancelToken } from '../src/traits.ts';
import { acquireSyncTargetLeaseWithTtl } from '../src/sync_lease.ts';
import { MemoryStorage } from './memory_storage.ts';
import { spawnFakeFtp, type FakeFtp } from '../../../testing/__fixtures__/fake-ftp.ts';

const storage = (root = 'deep-student-sync'): FtpStorage => new FtpStorage(
  { host: 'localhost', port: 21, username: 'user', password: 'pass', useTls: false },
  root,
);

const tempDirs: string[] = [];
const ftpServers: FakeFtp[] = [];
afterEach(async () => {
  clearCancelToken();
  vi.useRealTimers();
  while (ftpServers.length > 0) await ftpServers.pop()!.close();
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ftp-test-'));
  tempDirs.push(dir);
  return dir;
}

function fakeStorage(server: { host: string; port: number }, root = 'deep-student-sync', useTls = false): FtpStorage {
  return new FtpStorage({ host: server.host, port: server.port, username: 'user', password: 'pass', useTls }, root);
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  try { await promise; }
  catch (error) { return error as Error; }
  throw new Error('expected the operation to fail');
}

async function* chunksOf(data: Uint8Array, chunkSize = 4096): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < data.byteLength; offset += chunkSize) {
    yield data.subarray(offset, Math.min(offset + chunkSize, data.byteLength));
  }
}

describe('ftp.rs', () => {
  it('test_join_paths', () => {
    expect(joinPaths('root', 'file.txt')).toBe('root/file.txt');
    expect(joinPaths('root/', 'file.txt')).toBe('root/file.txt');
    expect(joinPaths('root', '/file.txt')).toBe('root/file.txt');
    expect(joinPaths('', 'file.txt')).toBe('file.txt');
    expect(joinPaths('root', '')).toBe('root');
    expect(joinPaths('', '')).toBe('');
  });

  it('test_remote_path', () => {
    const ftp = storage();
    expect(ftp.instanceBindingHint()).toBe('ftp|host=localhost|port=21|user=user|tls=false|root=deep-student-sync');
    expect(joinPaths('deep-student-sync', 'objects/basic/hello.txt')).toBe('deep-student-sync/objects/basic/hello.txt');
    expect(absolutePath('deep-student-sync/objects')).toBe('/deep-student-sync/objects');
    expect(absolutePath('')).toBe('/');
    expect(splitParentFilename('objects/basic/hello.txt')).toEqual(['objects/basic', 'hello.txt']);
    expect(splitParentFilename('hello.txt')).toEqual(['', 'hello.txt']);
  });

  it('test_pyftpdlib_not_retrievable_is_not_found', () => {
    const error = new CloudStorageError('FileSystem', 'FTP SIZE 失败：Invalid response: [550] 550 /missing/file.txt is not retrievable.');
    expect(isNotFoundError(error)).toBe(true);
  });

  it('test_not_found_whitelist_accepts_explicit_missing_messages', () => {
    for (const message of [
      'FTP SIZE 失败：Invalid response: [550] 550 No such file or directory.',
      'FTP MLSD 失败：Invalid response: [501] 501 No such directory.',
      'FTP CWD 失败：Invalid response: [550] 550 /a/b: No such file or directory',
      'FTP DELETE 失败：Invalid response: [550] 550 File not found.',
    ]) {
      expect(isNotFoundError(new CloudStorageError('FileSystem', message)), `应归类为 not-found: ${message}`).toBe(true);
    }
  });

  it('test_broad_not_found_substring_no_longer_matches', () => {
    for (const message of [
      'FTP DELETE 失败：object not found',
      'FTP CWD 失败：host not found',
      '连接失败：server not found in DNS',
      'FTP SIZE 失败：目标不存在',
    ]) {
      expect(isNotFoundError(new CloudStorageError('FileSystem', message)), `缺少状态码时不得归类为 not-found: ${message}`).toBe(false);
    }
  });

  it('test_unclassifiable_550_is_not_treated_as_missing', () => {
    for (const message of [
      'FTP DELETE 失败：Invalid response: [550] 550 Permission denied.',
      'FTP CWD 失败：Invalid response: [550] 550 Failed to change directory.',
      'FTP RM 失败：Invalid response: [550] 550 Requested action not taken.',
    ]) {
      expect(isNotFoundError(new CloudStorageError('FileSystem', message)), `无法归类的 550 不得当作 not-found: ${message}`).toBe(false);
    }
  });

  it('strict missing replies allow an absolute path but reject an access qualifier', () => {
    const explicit = { explicitOnly: true };
    const missing = new CloudStorageError('FileSystem', 'FTP SIZE 失败：Invalid response: [550] 550 /a/b: No such file.');
    const ambiguous = new CloudStorageError('FileSystem', 'FTP SIZE 失败：Invalid response: [550] 550 /a/b (no access): No such file.');
    expect(isNotFoundError(missing, explicit)).toBe(true);
    expect(isNotFoundError(ambiguous, explicit)).toBe(false);
  });

  it('explicit_missing_parent_directory_cwd_is_treated_as_absent', () => {
    for (const message of [
      'FTP CWD 失败：Invalid response: [550] 550 /root/data_governance/assets: No such file or directory',
      'FTP CWD 失败：Invalid response: [550] 550 Directory not found.',
      'FTP CWD 失败：Invalid response: [550] 550 410 Gone.',
    ]) {
      expect(isMissingDirectoryError(new CloudStorageError('FileSystem', message)), `expected ${message} to be treated as a missing directory`).toBe(true);
    }
  });

  it('test_extract_status_code', () => {
    expect(extractStatusCode('invalid response: [550] 550 no such file')).toBe(550);
    expect(extractStatusCode('ftp cwd 失败：550 no such directory.')).toBe(550);
    expect(extractStatusCode('object not found')).toBeNull();
    expect(extractStatusCode('connection reset')).toBeNull();
  });

  it('ambiguous_or_permission_denied_cwd_is_still_an_error', () => {
    for (const message of [
      'FTP CWD 失败：Invalid response: [550] 550 Failed to change directory.',
      'FTP CWD 失败：Invalid response: [550] 550 Permission denied.',
      'FTP CWD 失败：Invalid response: [550] 550 Requested action not taken.',
      'FTP CWD 失败：Invalid response: [450] 450 No such directory.',
      'FTP CWD 失败：Invalid response: [450] 450 /root/550: No such directory.',
    ]) {
      expect(isMissingDirectoryError(new CloudStorageError('FileSystem', message)), `expected ambiguous or non-550 CWD failure to remain an error: ${message}`).toBe(false);
    }
  });

  it('parses MLSD, POSIX and DOS listing lines', () => {
    const mlsd = parseMlsxLine('type=file;size=1024;modify=20200101120000; name.txt');
    expect(mlsd).toEqual({ name: 'name.txt', isDir: false, size: 1024, modified: Date.UTC(2020, 0, 1, 12, 0, 0) });
    const mlsdDir = parseMlsxLine('type=dir;modify=20200101120000; sub');
    expect(mlsdDir?.isDir).toBe(true);
    expect(parseMlsxLine('type=file;size=not-a-number; x')).toBeNull();
    expect(parseMlsxLine('type=socket; x')).toBeNull();

    const posix = parsePosixLine('-rw-r--r-- 1 user group 1234 Nov 5 2019 example.txt');
    expect(posix?.name).toBe('example.txt');
    expect(posix?.size).toBe(1234);
    expect(posix?.isDir).toBe(false);
    expect(posix?.modified).toBe(Date.UTC(2019, 10, 5));
    expect(parsePosixLine('drwxrwxr-x 1 root dialout 4096 Nov 5 2018 provola')?.isDir).toBe(true);
    expect(parsePosixLine('lrwxrwxrwx 1 u g 4 Jan 1 2020 link -> target')?.name).toBe('link');

    const dos = parseDosLine('10-19-20  03:19PM <DIR> pub');
    expect(dos).toMatchObject({ name: 'pub', isDir: true, size: 0 });
    expect(parseDosLine('04-08-14  03:09PM 403   readme.txt')).toMatchObject({ name: 'readme.txt', isDir: false, size: 403 });
  });

  it('ftp_timestamp_rejects_an_invalid_mlsd_calendar_date', () => {
    expect(parseMlsxLine('type=file;size=3;modify=20230230010203; bad.txt')).toBeNull();
  });

  it('ftp_timestamp_accepts_a_valid_leap_day', () => {
    expect(parseMlsxLine('type=file;size=3;modify=20240229010203; leap.txt'))
      .toMatchObject({ modified: Date.UTC(2024, 1, 29, 1, 2, 3) });
  });

  it('ftp_timestamp_preserves_the_mlsd_systemtime_pre_epoch_fallback', () => {
    // suppaftp casts timestamp() to u64, then checked_add falls back to epoch.
    expect(parseMlsxLine('type=file;size=3;modify=19000101000000; old.txt'))
      .toMatchObject({ modified: 0 });
  });

  it('ftp_timestamp_uses_whole_seconds_for_the_mlsd_systemtime', () => {
    // chrono timestamp() excludes the leap-second nanosecond component.
    expect(parseMlsxLine('type=file;size=3;modify=20161231235960; leap.txt'))
      .toMatchObject({ modified: Date.UTC(2016, 11, 31, 23, 59, 59) });
  });

  it('uses the same RFC 3659 fractional timestamps for MLSD and MDTM', async () => {
    const { server, host, port } = await spawnFakeFtp({ files: { '/deep-student-sync/物理.txt': 'practice' } });
    ftpServers.push(server);
    server.modified.set('/deep-student-sync/物理.txt', '20261220010504.12345');
    const remote = fakeStorage({ host, port });
    expect((await remote.stat('物理.txt'))?.lastModified).toBe('2026-12-20T01:05:04.123Z');
    expect((await remote.list(''))[0]?.lastModified).toBe('2026-12-20T01:05:04.123Z');
    expect(parseMlsxLine('type=file;modify=20261220010504.; invalid')).toBeNull();
  });

  it.each(['20230230010203', '20161231235960'])('ftp_timestamp_rejects_invalid_mdtm_via_real_stat: %s', async timestamp => {
    const { server, host, port } = await spawnFakeFtp({
      files: { '/deep-student-sync/bad-time.txt': 'abc' },
    });
    ftpServers.push(server);
    server.modified.set('/deep-student-sync/bad-time.txt', timestamp);
    const error = await failure(fakeStorage({ host, port }).stat('bad-time.txt'));
    expect(error).toBeInstanceOf(CloudStorageError);
    expect(error).toMatchObject({ value: { error_type: 'FileSystem' } });
    expect(error.message).toContain('FTP MDTM 失败');
    expect(server.commands.some(command => command.startsWith('MDTM '))).toBe(true);
  });

  it('parse_list_entry_prefers_mlsd_then_list', () => {
    // A LIST-only server must give the same usable object key as MLSD.
    expect(parseListEntry('type=file;size=3; a.txt')?.name).toBe('a.txt');
    expect(parseListEntry('-rw-r--r-- 1 u g 10 Jan 1 2020 a.txt'))
      .toEqual({ name: 'a.txt', size: 10, isDir: false, modified: Date.UTC(2020, 0, 1) });
    expect(parsePosixLine('-rw-r--r-- 1 u g 10 Jan 1 2020 a.txt')?.name).toBe('a.txt');
    expect(parseListEntry('10-19-20  03:19PM <DIR> study')).toMatchObject({ name: 'study', isDir: true });
    expect(parseListEntry('type=file;size=5;  语文; 复习.json')?.name).toBe(' 语文; 复习.json');
    expect(parseListEntry('type=cdir; /sync')?.name).toBe('.');
    expect(parseListEntry('type=pdir; /')?.name).toBe('..');
    expect(parseListEntry('incomplete directory listing')).toBeNull();
  });

  it('ftps_sends_auth_tls_before_credentials', async () => {
    const { server, host, port } = await spawnFakeFtp();
    ftpServers.push(server);
    const storage = fakeStorage({ host, port }, 'deep-student-sync', true);
    const internals = storage as unknown as { createClient(): Promise<unknown> };

    const error = await failure(internals.createClient());
    expect(error.message).toContain('FTP TLS 升级失败');
    expect(server.commands[0]).toBe('AUTH TLS');
    expect(server.commands.some(command => command.startsWith('USER '))).toBe(false);
    expect(server.commands.some(command => command.startsWith('PASS '))).toBe(false);
  });

  it('upload_writes_a_tmp_object_then_renames_it', async () => {
    const { server, host, port } = await spawnFakeFtp({ dirs: ['/deep-student-sync'] });
    ftpServers.push(server);
    const storage = fakeStorage({ host, port });

    await storage.put('dir/a.txt', Buffer.from('hello'));

    const storIndex = server.commands.findIndex(command => command.startsWith('STOR '));
    expect(storIndex).toBeGreaterThanOrEqual(0);
    const stor = server.commands[storIndex]!;
    const tempName = stor.slice('STOR '.length);
    expect(tempName).toMatch(/^a\.txt\.tmp-[0-9a-f]{32}$/);
    expect(server.commands.slice(storIndex + 1, storIndex + 6)).toEqual([
      `SIZE ${tempName}`, 'EPSV', `RETR ${tempName}`, `RNFR ${tempName}`, 'RNTO a.txt',
    ]);
    expect(server.files.get('/deep-student-sync/dir/a.txt')?.toString()).toBe('hello');
    expect([...server.files.keys()].some(path => path.includes('.tmp-'))).toBe(false);
  });

  it.each(['SIZE', 'RNFR'])('does not publish after the sync lease expires during %s', async step => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const lease = await acquireSyncTargetLeaseWithTtl(new MemoryStorage(), 'device', 60_000);
    setCancelToken(lease.lossSignal, () => { lease.heartbeatFailure(); });
    const key = 'data_governance/format.json';
    const path = '/deep-student-sync/' + key;
    try {
      const ftp = await spawnFakeFtp({
        intercept(command, server) {
          if (command.startsWith(step + ' format.json.tmp-')) {
            vi.setSystemTime(Date.now() + 60_001);
            server.addFile(path, 'peer');
          }
          return null;
        },
      });
      ftpServers.push(ftp.server);
      await expect(fakeStorage(ftp).put(key, Buffer.from('mine'))).rejects.toMatchObject({ message: '云同步已取消' });
      expect(ftp.server.commands).not.toContain('RNTO format.json');
      expect(ftp.server.commands.some(command => command.startsWith('RNFR '))).toBe(step === 'RNFR');
      expect(ftp.server.commands.filter(command => command.startsWith('STOR '))).toHaveLength(1);
      expect(ftp.server.commands.some(line => line.startsWith('DELE '))).toBe(false);
      expect([...ftp.server.files.keys()].filter(name => name.startsWith(path + '.tmp-'))).toHaveLength(1);
      clearCancelToken();
      expect(await fakeStorage(ftp).get(key)).toEqual(new TextEncoder().encode('peer'));
      expect(lease.lossSignal.reason).toMatchObject({ message: '租约已过期' });
    } finally { await lease.release(); }
  });

  it.each([7, 256 * 1024])('stops after cancellation at the first data progress callback (%i bytes)', async size => {
    const cancel = new AbortController();
    setCancelToken(cancel.signal);
    const local = join(await tempDir(), 'payload');
    await writeFile(local, Buffer.alloc(size, 42));
    const path = '/deep-student-sync/payload';
    const ftp = await spawnFakeFtp({ files: { [path]: 'prior' } });
    ftpServers.push(ftp.server);
    const progress: number[] = [];
    const upload = fakeStorage(ftp).putFile('payload', local, done => {
      progress.push(done);
      if (done > 0) cancel.abort();
    });
    await expect(upload).rejects.toThrow('云同步已取消');
    expect(progress).toEqual([0, Math.min(size, 64 * 1024)]);
    const staged = [...ftp.server.files].filter(([key]) => key.startsWith(path + '.tmp-'));
    expect(staged.map(([, bytes]) => bytes.length)).toEqual([progress[1]]);
    expect(ftp.server.commands).not.toContain('RNTO payload');
    expect(ftp.server.commands.filter(command => command.startsWith('STOR '))).toHaveLength(1);
    expect(ftp.server.commands.some(line => line.startsWith('DELE '))).toBe(false);
    expect(ftp.server.files.get(path)?.toString()).toBe('prior');
  });

  it('does not delete a live object when cancelled during CWD', async () => {
    const cancel = new AbortController();
    setCancelToken(cancel.signal);
    const path = '/deep-student-sync/dir/file';
    const ftp = await spawnFakeFtp({
      files: { [path]: 'prior' },
      intercept(command) {
        if (command === 'CWD /deep-student-sync/dir') cancel.abort();
        return null;
      },
    });
    ftpServers.push(ftp.server);
    await expect(fakeStorage(ftp).delete('dir/file')).rejects.toThrow('云同步已取消');
    expect(ftp.server.commands).not.toContain('DELE file');
    expect(ftp.server.files.get(path)?.toString()).toBe('prior');
  });

  it.each(['CWD /', 'EPSV'])('does not start another FTP write after cancellation during %s', async step => {
    const cancel = new AbortController();
    setCancelToken(cancel.signal);
    const ftp = await spawnFakeFtp({
      intercept(command) {
        if (command === step) cancel.abort();
        return null;
      },
    });
    ftpServers.push(ftp.server);
    await expect(fakeStorage(ftp).put('dir/file', Buffer.from('new'))).rejects.toThrow('云同步已取消');
    const commands = ftp.server.commands;
    expect(commands).toContain(step);
    expect(commands.slice(commands.indexOf(step) + 1).filter(c => /^(MKD|STOR|RNFR|RNTO) /.test(c))).toEqual([]);
  });

  it('reports an exhausted FTP budget to the outer uploader', async () => {
    vi.useFakeTimers();
    const attempt = vi.fn(async () => { throw new CloudStorageError('Network', 'connection reset'); });
    const result = withRetry(attempt).catch(error => error);
    await vi.advanceTimersByTimeAsync(3000);
    const error = await result;
    expect(error.message).toContain('connection reset');
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(isTerminalTransferError(error)).toBe(true);
  });

  it('interrupts FTP backoff and never replays the failed attempt after cancellation', async () => {
    vi.useFakeTimers();
    const cancel = new AbortController();
    setCancelToken(cancel.signal);
    const attempt = vi.fn(async () => { throw new CloudStorageError('Network', 'connection closed'); });
    const result = withRetry(attempt).catch(error => error);
    await vi.advanceTimersByTimeAsync(500);
    expect(attempt).toHaveBeenCalledTimes(1);
    cancel.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect.soft(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toMatchObject({ message: '云同步已取消' });
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('rechecks lease expiry before replaying a write after FTP backoff', async () => {
    vi.useFakeTimers();
    const lease = await acquireSyncTargetLeaseWithTtl(new MemoryStorage(), 'device', 60_000);
    setCancelToken(lease.lossSignal, () => { lease.heartbeatFailure(); });
    try {
      const attempt = vi.fn(async () => 'published').mockRejectedValueOnce(new CloudStorageError('Network', 'connection closed'));
      const result = withRetry(attempt).catch(error => error);
      await vi.advanceTimersByTimeAsync(500);
      // Wall time jumps while the expiry timer is still queued, as after a system suspend.
      vi.setSystemTime(Date.now() + 60_001);
      expect(lease.lossSignal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(500);
      expect(attempt).toHaveBeenCalledTimes(1);
      expect(await result).toMatchObject({ message: '云同步已取消' });
      expect(lease.lossSignal.reason).toMatchObject({ message: '租约已过期' });
    } finally { await lease.release(); }
  });

  it('does not retry a rejected RNTO after cancellation', async () => {
    const cancel = new AbortController();
    setCancelToken(cancel.signal);
    const ftp = await spawnFakeFtp({
      intercept(command) {
        if (command === 'RNTO index') {
          cancel.abort();
          return { code: 451, text: 'Transient rename failure' };
        }
        return null;
      },
    });
    ftpServers.push(ftp.server);
    await expect(fakeStorage(ftp).put('index', Buffer.from('value'))).rejects.toThrow('云同步已取消');
    expect(ftp.server.commands.filter(line => line === 'RNTO index')).toHaveLength(1);
    expect(ftp.server.commands.some(line => line.startsWith('DELE '))).toBe(false);
    expect(ftp.server.files.has('/deep-student-sync/index')).toBe(false);
    expect([...ftp.server.files.values()].map(bytes => bytes.toString())).toEqual(['value']);
  });

  it('ftp_contract_source_guards', async () => {
    const { server, host, port } = await spawnFakeFtp({
      files: { '/deep-student-sync/a.txt': 'abc' },
    });
    ftpServers.push(server);
    const storage = fakeStorage({ host, port });

    // Verify the staged object before replacing the published name.
    await storage.put('dir/a.txt', Buffer.from('hello'));
    const storIndex = server.commands.findIndex(command => command.startsWith('STOR '));
    expect(storIndex).toBeGreaterThanOrEqual(0);
    const tempName = server.commands[storIndex]!.slice('STOR '.length);
    expect(tempName).toMatch(/^a\.txt\.tmp-[0-9a-f]{32}$/);
    expect(server.commands.slice(storIndex + 1, storIndex + 6)).toEqual([
      `SIZE ${tempName}`, 'EPSV', `RETR ${tempName}`, `RNFR ${tempName}`, 'RNTO a.txt',
    ]);

    // MLSD is preferred and directories are traversed.
    const files = await storage.list('');
    expect(server.commands.some(command => command.startsWith('MLSD '))).toBe(true);
    expect(files.map(file => file.key)).toContain('a.txt');

    // Not-found classification is gated on an FTP status code, not a broad substring.
    expect(isNotFoundError(new CloudStorageError('FileSystem', 'FTP DELETE 失败：object not found'))).toBe(false);
    expect(isNotFoundError(new CloudStorageError('FileSystem', 'FTP SIZE 失败：Invalid response: [550] 550 No such file.'))).toBe(true);

    // Data-channel operations carry a positive timeout bound.
    expect(transferTimeoutMs(0)).toBeGreaterThan(0);

    // ftp.rs `self.get_bounded(key, MEMORY_GET_DEFAULT_BUDGET_BYTES)`: legacy get() is budgeted.
    const huge = await spawnFakeFtp({
      files: { '/deep-student-sync/huge.bin': 'x' },
      intercept: command => (command === 'SIZE huge.bin'
        ? { code: 213, text: String(MEMORY_GET_DEFAULT_BUDGET_BYTES + 1) } : null),
    });
    ftpServers.push(huge.server);
    const budgetError = await failure(fakeStorage({ host: huge.host, port: huge.port }).get('huge.bin'));
    expect(budgetError.message).toContain('超出调用方内存预算');
    expect(huge.server.commands.some(command => command.startsWith('RETR '))).toBe(false);

    // Source guards with no observable counterpart in a fake server (ftp.rs rustls/suppaftp
    // backend choice, FTP_DATA_TIMEOUT, read_with_timeout): TLS comes from Node's built-in
    // `node:tls`, every data-channel step and each RETR read is bounded by FTP_DATA_TIMEOUT_MS.
    const source = await readFile(new URL('../src/ftp.ts', import.meta.url), 'utf8');
    const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map(match => match[1]!);
    expect(imports.filter(specifier => !specifier.startsWith('.'))).toEqual(
      ['node:events', 'node:fs/promises', 'node:os', 'node:net', 'node:tls']);
    expect(imports).toContain('../../../platform/util/path.ts');
    expect(source).toContain('stream: idleGuarded(socket, this.control, this.active)');
    expect(source.match(/FTP_DATA_TIMEOUT_MS,\n/g)?.length).toBeGreaterThanOrEqual(4);
  });

  it('stops after a rejected FTP login without starting a transfer', async () => {
    const ftp = await spawnFakeFtp({
      intercept: command => command.startsWith('PASS ') ? { code: 530, text: 'Not logged in' } : null,
    });
    ftpServers.push(ftp.server);
    const error = await failure(fakeStorage(ftp).put('index', Buffer.from('value')));
    expect(error.message).toContain('530');
    expect(error.message).not.toContain('Not logged in');
    expect(isTerminalTransferError(error)).toBe(true);
    expect(error).toMatchObject({ value: { details: { ftpStatusCode: 530 } } });
    expect(ftp.server.commands.filter(command => command.startsWith('USER '))).toHaveLength(1);
    expect(ftp.server.files.size).toBe(0);
  });

  it('recovers once from TYPE 421 on a fresh session', async () => {
    let types = 0;
    const ftp = await spawnFakeFtp({
      intercept: command => command === 'TYPE I' && ++types === 1 ? { code: 421, text: 'Try later' } : null,
    });
    ftpServers.push(ftp.server);
    await fakeStorage(ftp).put('index', Buffer.from('new'));
    expect(types).toBe(2);
    expect(ftp.server.files.get('/deep-student-sync/index')?.toString()).toBe('new');
  });

  it.each(['EPSV', 'PASV'])('stops after a permanent %s refusal', async stage => {
    const ftp = await spawnFakeFtp({
      intercept(command) {
        if (command === 'EPSV' && stage === 'PASV') return { code: 502, text: 'Unsupported' };
        if (command === 'EPSV' || command === 'PASV') return { code: 530, text: 'Not logged in' };
        return null;
      },
    });
    ftpServers.push(ftp.server);
    const error = await failure(fakeStorage(ftp).put('index', Buffer.from('new')));
    expect(ftp.server.commands.filter(c => c.startsWith('USER '))).toHaveLength(1);
    expect(ftp.server.commands.includes('PASV')).toBe(stage === 'PASV');
    expect(error).toMatchObject({ value: { details: { ftpStatusCode: 530 } } });
    expect(isTerminalTransferError(error)).toBe(true);
  });

  it('does not send RNTO when the owner changes during RNFR', async () => {
    const cancel = new AbortController();
    setCancelToken(cancel.signal);
    const path = '/deep-student-sync/index';
    const ftp = await spawnFakeFtp({
      files: { [path]: 'prior' },
      intercept(command, server) {
        if (command.startsWith('RNFR ')) {
          server.addFile('/deep-student-sync/' + command.slice(5), 'replacement');
          cancel.abort();
          setCancelToken(new AbortController().signal);
        }
        return null;
      },
    });
    ftpServers.push(ftp.server);
    await expect(fakeStorage(ftp).put('index', Buffer.from('new'))).rejects.toThrow('已取消');
    expect(ftp.server.commands).not.toContain('RNTO index');
    expect([...ftp.server.files].filter(([key]) => key.startsWith(path + '.tmp-')).map(([, bytes]) => bytes.toString()))
      .toEqual(['replacement']);
    expect(ftp.server.commands.some(line => line.startsWith('DELE '))).toBe(false);
    expect(ftp.server.files.get(path)?.toString()).toBe('prior');
  });

  it('preserves the local target on cancellation at final RETR progress', async () => {
    const cancel = new AbortController();
    setCancelToken(cancel.signal);
    const ftp = await spawnFakeFtp({ files: { '/deep-student-sync/index': 'new' } });
    ftpServers.push(ftp.server);
    const local = join(await tempDir(), 'index');
    await writeFile(local, 'prior');
    await expect(fakeStorage(ftp).getFile('index', local, null, (done, total) => {
      if (done === total) cancel.abort();
    })).rejects.toThrow('已取消');
    expect(await readFile(local, 'utf8')).toBe('prior');
    expect(ftp.server.commands.filter(c => c === 'RETR index')).toHaveLength(1);
  });

  it('retries an explicitly temporary FTP rename failure on a fresh upload', async () => {
    let first = true;
    const ftp = await spawnFakeFtp({
      intercept(command) {
        if (command !== 'RNTO index' || !first) return null;
        first = false;
        return { code: 451, text: 'Try again later' };
      },
    });
    ftpServers.push(ftp.server);
    await fakeStorage(ftp).put('index', Buffer.from('value'));
    expect(ftp.server.commands.filter(command => command === 'RNTO index')).toHaveLength(2);
    expect([...ftp.server.files.keys()].filter(key => key.includes('index.tmp-'))).toHaveLength(1);
    expect(ftp.server.commands.some(line => line.startsWith('DELE '))).toBe(false);
    expect(ftp.server.files.get('/deep-student-sync/index')?.toString()).toBe('value');
  });

  it.each(['same', 'peer', 'absent', 'late replacement'])(
    'checks the FTP destination after a refused STOR even without a checksum (%s)', async mode => {
      const path = '/deep-student-sync/index';
      const bytes = Buffer.alloc(131089, 42), other = Buffer.from(bytes);
      other[other.length - 1] = 43;
      const local = join(await tempDir(), 'index');
      await writeFile(local, bytes);
      let attempts = 0;
      const ftp = await spawnFakeFtp({
        intercept(line, server) {
          if (line.startsWith('STOR index.tmp-') && ++attempts === 1) {
            if (mode === 'same' || mode === 'peer') server.addFile(path, mode === 'same' ? bytes : other);
            return { code: 451, text: 'Try later' };
          }
          if (mode === 'late replacement' && line.startsWith('RETR index.tmp-')) server.addFile(path, other);
          return null;
        },
      });
      ftpServers.push(ftp.server);
      const upload = fakeStorage(ftp).putFile('index', local);
      const success = mode === 'absent' || mode === 'same';
      if (success) expect(await upload).toBe(createHash('sha256').update(bytes).digest('hex'));
      else await expect(upload).rejects.toThrow('正式对象已更换');
      const { files, commands } = ftp.server;
      expect(attempts).toBe(mode === 'same' || mode === 'peer' ? 1 : 2);
      expect(files.get(path)?.equals(success ? bytes : other)).toBe(true);
      expect(commands.filter(line => line === 'RNTO index')).toHaveLength(mode === 'absent' ? 1 : 0);
      expect(commands.some(line => line.startsWith('DELE '))).toBe(false);
    },
  );

  it.each(['cancel', 'lease loss', 'size refused', 'read refused', 'short', 'late replacement', 'changed source'])(
    'stops retrying a refused FTP rename on %s', async mode => {
      const path = '/deep-student-sync/index';
      const controller = new AbortController();
      const closed = vi.fn();
      setCancelToken(controller.signal, () => {
        if (mode === 'lease loss' && controller.signal.aborted) throw new Error('lease expired');
      });
      let attempts = 0;
      const local = join(await tempDir(), 'payload');
      await writeFile(local, 'ours');
      const late = mode === 'late replacement' || mode === 'changed source';
      const ftp = await spawnFakeFtp({
        intercept(line, server) {
          if (line === 'RNTO index' && ++attempts === 1) {
            if (!late) server.addFile(path, 'peer');
            if (mode === 'changed source') writeFileSync(local, 'next');
            return { code: 451, text: 'Try later' };
          }
          if (line === 'SIZE index' && mode === 'size refused') return { code: 451, text: 'Busy' };
          if (line === 'RETR index') {
            if (mode === 'read refused') return { code: 550, text: 'No such file' };
            if (mode === 'short') server.addFile(path, 'xx');
          }
          if (attempts === 1 && mode === 'late replacement' && line.startsWith('RETR index.tmp-')) {
            server.addFile(path, 'peer');
          }
          return null;
        },
        stallData: line => line === 'RETR index' && (mode === 'cancel' || mode === 'lease loss')
          ? channel => {
            channel.on('close', closed);
            channel.resume();
            channel.write('p', () => controller.abort());
          } : undefined,
      });
      ftpServers.push(ftp.server);
      const error = await failure(fakeStorage(ftp).putFile('index', local));
      if (mode === 'cancel' || mode === 'lease loss') {
        expect(error.message).toBe(mode === 'cancel' ? '云同步已取消' : 'lease expired');
        await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      } else expect(isTerminalTransferError(error)).toBe(true);
      const { files, commands } = ftp.server;
      expect(files.get(path)?.toString()).toBe(mode === 'short' ? 'xx' : mode === 'changed source' ? undefined : 'peer');
      expect(commands.filter(line => line.startsWith('STOR '))).toHaveLength(late ? 2 : 1);
      expect(commands.filter(line => line.startsWith('RNFR '))).toHaveLength(1);
      expect(commands.filter(line => line === 'RNTO index')).toHaveLength(1);
      expect(commands.some(line => line.startsWith('DELE '))).toBe(false);
    },
  );

  it('consults the publication check with confirmed FTP absence before a second STOR', async () => {
    const check = vi.fn(async () => { throw new Error('revision missing'); });
    const ftp = await spawnFakeFtp({ rntoStatus: 451 });
    ftpServers.push(ftp.server);
    const error = await failure(fakeStorage(ftp).put('index', Buffer.from('ours'), check));
    expect(error.message).toContain('revision missing');
    expect(isTerminalTransferError(error)).toBe(true);
    expect(check).toHaveBeenCalledExactlyOnceWith(null);
    expect(ftp.server.commands.filter(line => line.startsWith('STOR '))).toHaveLength(1);
    expect(ftp.server.commands.filter(line => line.startsWith('USER '))).toHaveLength(2);
    expect(ftp.server.commands.some(line => line.startsWith('DELE '))).toBe(false);
  });

  it('keeps the temporary object after a rejected rename without publishing it', async () => {
    const { server, host, port } = await spawnFakeFtp({ rntoStatus: 550 });
    ftpServers.push(server);
    const storage = fakeStorage({ host, port });

    const error = await failure(storage.put('dir/a.txt', Buffer.from('hello')));
    expect(error.message).toContain('FTP RENAME 失败');
    expect(server.commands.filter(command => command === 'RNTO a.txt')).toHaveLength(1);
    expect(server.commands.some(command => command.startsWith('DELE a.txt.tmp-'))).toBe(false);
    expect(server.files.has('/deep-student-sync/dir/a.txt')).toBe(false);
    expect([...server.files.keys()].filter(path => path.includes('.tmp-'))).toHaveLength(1);
  });

  it('listing_prefers_mlsd_and_recurses_into_subdirectories', async () => {
    const { server, host, port } = await spawnFakeFtp({
      files: {
        '/deep-student-sync/a.txt': 'abc',
        '/deep-student-sync/b/c.txt': 'hello',
      },
    });
    server.modified.set('/deep-student-sync/b/c.txt', '20260102120000');
    ftpServers.push(server);
    const storage = fakeStorage({ host, port });

    const files = await storage.list('');
    expect(files.map(file => file.key)).toEqual(['b/c.txt', 'a.txt']);
    expect(files[0]!.size).toBe(5);
    expect(files[0]!.lastModified).toBe('2026-01-02T12:00:00Z');
    const listings = server.commands.filter(command => command.startsWith('MLSD ') || command.startsWith('LIST '));
    expect(listings).toEqual(['MLSD /deep-student-sync', 'MLSD /deep-student-sync/b']);
  });

  it('connection check fails when CWD succeeds but both directory listings are denied', async () => {
    const { server, host, port } = await spawnFakeFtp({
      dirs: ['/deep-student-sync'],
      intercept: command => /^(MLSD|LIST) /.test(command) ? { code: 550, text: 'Permission denied.' } : null,
    });
    ftpServers.push(server);
    const error = await failure(fakeStorage({ host, port }).checkConnection());
    expect(error.message).toContain('Permission denied');
    expect(server.commands).toContain('CWD /deep-student-sync');
    expect(server.commands).toContain('LIST /deep-student-sync');
  });

  it('connection check reads only the root even when the server requires LIST', async () => {
    const state = await spawnFakeFtp({
      dirs: ['/deep-student-sync/subfolder'],
      mlsdStatus: 500,
    });
    ftpServers.push(state.server);
    await fakeStorage(state).checkConnection();
    expect(state.server.commands.filter(command => /^(MLSD|LIST) /.test(command)))
      .toEqual(['MLSD /deep-student-sync', 'LIST /deep-student-sync']);
  });

  it('listing_falls_back_to_list_when_mlsd_is_rejected', async () => {
    const { server, host, port } = await spawnFakeFtp({
      files: { '/deep-student-sync/a.txt': 'abc' },
      mlsdStatus: 500,
    });
    ftpServers.push(server);
    const storage = fakeStorage({ host, port });

    const files = await storage.list('');
    expect(server.commands.some(command => command.startsWith('LIST '))).toBe(true);
    // A malformed key here made actual listVersions() calls request the
    // entire Unix permission/date line as the manifest file name.
    expect(files).toHaveLength(1);
    expect(files[0]!.key).toBe('a.txt');
    expect(files[0]!.size).toBe(3);
    expect(files[0]!.lastModified).toBe('2026-01-01T00:00:00Z');
  });

  it.each([undefined, 500])('round-trips hidden user files in nested listings (MLSD status %s)', async mlsdStatus => {
    const key = '学习/.skills/.笔记; 章节.txt';
    const server = await spawnFakeFtp({
      files: { [`/deep-student-sync/${key}`]: 'notes' },
      mlsdStatus,
    });
    ftpServers.push(server.server);
    const remote = fakeStorage(server);
    expect(await remote.list('学习/')).toMatchObject([{ key, size: 5 }]);
    expect(Buffer.from((await remote.get(key))!).toString()).toBe('notes');
  });

  it('listing_reports_truncation_after_the_directory_budget', async () => {
    const dirs: string[] = [];
    for (let index = 0; index <= FTP_LIST_MAX_DIRS; index += 1) {
      dirs.push(`/deep-student-sync/d${index}`);
    }
    const { server, host, port } = await spawnFakeFtp({ dirs });
    ftpServers.push(server);
    const storage = fakeStorage({ host, port });

    const outcome = await storage.listOutcome('');
    expect(outcome.truncated).toBe(true);
    expect(outcome.files).toEqual([]);
    expect(server.commands.filter(command => command.startsWith('MLSD ')))
      .toHaveLength(FTP_LIST_MAX_DIRS);
  });

  it('ambiguous_550_is_an_error_and_explicit_missing_is_null', async () => {
    const { server, host, port } = await spawnFakeFtp({
      files: { '/deep-student-sync/a.txt': 'abc' },
      intercept: command => (command === 'SIZE a.txt' ? { code: 550, text: 'Permission denied.' } : null),
    });
    ftpServers.push(server);
    const storage = fakeStorage({ host, port });

    const error = await failure(storage.get('a.txt'));
    expect(error.message).toContain('FTP SIZE 失败');
    expect(error.message).toContain('Permission denied');

    const missing = await spawnFakeFtp({ files: { '/deep-student-sync/a.txt': 'abc' } });
    ftpServers.push(missing.server);
    expect(await fakeStorage(missing).get('missing.txt')).toBeNull();
  });

  it.each([
    { reply: 'No such file or directory.', errorType: 'NotFound' },
    { reply: 'Permission denied.', errorType: 'FileSystem' },
    { reply: 'File is not retrievable: access denied.', errorType: 'FileSystem' },
    { reply: 'File not found or access denied.', errorType: 'FileSystem' },
    { reply: 'File unavailable (file not found, no access).', errorType: 'FileSystem' },
    { reply: 'File is not retrievable.', errorType: 'FileSystem' },
  ])('classifies RETR 550 "$reply" after a successful SIZE', async ({ reply, errorType }) => {
    let blockDownload = true;
    const { server, host, port } = await spawnFakeFtp({
      files: { '/deep-student-sync/pack.bin': 'abcd' },
      intercept: command => blockDownload && command === 'RETR pack.bin' ? { code: 550, text: reply } : null,
    });
    ftpServers.push(server);
    const storage = fakeStorage({ host, port });
    const error = await failure(storage.getRange('pack.bin', 1, 2));
    expect(error).toMatchObject({ value: { error_type: errorType } });
    if (errorType === 'FileSystem') expect(error.message).toContain(reply);
    const size = server.commands.indexOf('SIZE pack.bin');
    expect(size).toBeGreaterThanOrEqual(0);
    expect(server.commands.indexOf('RETR pack.bin')).toBeGreaterThan(size);

    blockDownload = false;
    expect(await storage.getRange('pack.bin', 1, 2)).toEqual(new Uint8Array([98, 99]));
  });

  it.each(['File is not retrievable.', 'File unavailable (file not found, no access).'])(
    'keeps ambiguous SIZE 550 "%s" as an error for stat and reads', async reply => {
      const { server, host, port } = await spawnFakeFtp({
        files: { '/deep-student-sync/pack.bin': 'abcd' },
        intercept: command => command === 'SIZE pack.bin' ? { code: 550, text: reply } : null,
      });
      ftpServers.push(server);
      const storage = fakeStorage({ host, port });
      for (const operation of [() => storage.stat('pack.bin'), () => storage.getRange('pack.bin', 0, 4)]) {
        const error = await failure(operation());
        expect(error).toMatchObject({ value: { error_type: 'FileSystem' } });
        expect(error.message).toContain(reply);
      }
      expect(server.commands).not.toContain('RETR pack.bin');
    });

  it('does not treat an ambiguous directory listing as an empty directory', async () => {
    const reply = 'Directory unavailable (directory not found, no access).';
    const { server, host, port } = await spawnFakeFtp({
      files: { '/deep-student-sync/pack.bin': 'abcd' },
      intercept: command => /^(MLSD|LIST) /.test(command) ? { code: 550, text: reply } : null,
    });
    ftpServers.push(server);
    const error = await failure(fakeStorage({ host, port }).list(''));
    expect(error).toMatchObject({ value: { error_type: 'FileSystem' } });
    expect(error.message).toContain(reply);
  });

  it.each(['RETR pack.bin', 'MLSD /deep-student-sync'])(
    'returns a network error when data resets before any reply to %s', async command => {
      let reset = true;
      const { server, host, port } = await spawnFakeFtp({
        files: { '/deep-student-sync/pack.bin': 'abcd' },
        resetDataBeforeReply: line => reset && line === command,
      });
      ftpServers.push(server);
      const storage = fakeStorage({ host, port });
      const operation = command.startsWith('RETR') ? () => storage.getRange('pack.bin', 1, 2) : () => storage.list('');
      const error = await failure(operation());
      expect(error).toMatchObject({ value: { error_type: 'Network' } });
      expect(error.message).toContain('ECONNRESET');
      expect(server.commands).not.toContain('QUIT');

      reset = false;
      expect(await storage.getRange('pack.bin', 1, 2)).toEqual(new Uint8Array([98, 99]));
      expect((await storage.list('')).map(file => file.key)).toEqual(['pack.bin']);
    });

  it.each([
    { metadata: { code: 550, text: 'No such file or directory.' }, missing: true },
    { metadata: { code: 550, text: 'Permission denied.' }, missing: false },
    { metadata: { code: 502, text: 'Command not implemented.' }, missing: false },
  ])('checks ambiguous SIZE with MLST: $metadata.text', async ({ metadata, missing }) => {
    const { server, host, port } = await spawnFakeFtp({
      dirs: ['/deep-student-sync'],
      intercept: command => {
        if (command === 'SIZE pack.bin') return { code: 550, text: '/deep-student-sync/pack.bin is not retrievable.' };
        if (command === 'MLST pack.bin') return metadata;
        return null;
      },
    });
    ftpServers.push(server);
    const storage = fakeStorage({ host, port });
    if (missing) {
      expect(await storage.stat('pack.bin')).toBeNull();
      expect(await storage.getBounded('pack.bin', 4)).toBeNull();
    } else {
      const error = await failure(storage.getBounded('pack.bin', 4));
      expect(error).toMatchObject({ value: { error_type: 'FileSystem' } });
      expect(error.message).toContain('is not retrievable.');
    }
    expect(server.commands).toContain('MLST pack.bin');
  });

  it('retries on a fresh session when data ends without a transfer reply', async () => {
    const command = 'RETR pack.bin';
    let notifyDataEnd!: () => void;
    const fin = new Promise<void>(resolve => { notifyDataEnd = resolve; });
    let firstAttempt = true;
    const { server, host, port } = await spawnFakeFtp({
      files: { '/deep-student-sync/pack.bin': 'abcd' },
      endDataWithoutReply: line => {
        if (line !== command || !firstAttempt) return undefined;
        firstAttempt = false;
        return notifyDataEnd;
      },
    });
    ftpServers.push(server);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const result = expect(fakeStorage({ host, port }).get('pack.bin')).resolves.toEqual(new Uint8Array([97, 98, 99, 100]));
      await fin;
      await vi.advanceTimersByTimeAsync(FTP_DATA_TIMEOUT_MS + 1_000);
      await result;
      expect(server.commands.filter(line => line === command)).toHaveLength(2);
      expect(server.commands.filter(line => line.startsWith('USER '))).toHaveLength(2);
      expect(server.commands.filter(line => line === 'QUIT')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('budget_is_rejected_before_the_data_channel_is_opened', async () => {
    const { server, host, port } = await spawnFakeFtp({
      files: { '/deep-student-sync/a.bin': '0123456789' },
    });
    ftpServers.push(server);
    const storage = fakeStorage({ host, port });

    const error = await failure(storage.getBounded('a.bin', 4));
    expect(error.message).toContain('超出调用方内存预算');
    expect(server.commands.some(command => command.startsWith('RETR '))).toBe(false);
    expect(server.commands.some(command => command === 'EPSV')).toBe(false);
  });

  it('put_file preserves both versions when the staged size is wrong', async () => {
    const dir = await tempDir();
    const local = join(dir, 'a.txt');
    await writeFile(local, 'hello');

    const short = await spawnFakeFtp({ files: { '/deep-student-sync/a.txt': 'existing' }, storeLimit: 3 });
    ftpServers.push(short.server);
    const error = await failure(fakeStorage(short).putFile('a.txt', local));
    expect(error.message).toContain('云端对象上传后大小不一致');
    expect(short.server.commands.some(command => command.startsWith('DELE a.txt.tmp-'))).toBe(false);
    expect(short.server.commands).not.toContain('RNTO a.txt');
    expect(short.server.files.get('/deep-student-sync/a.txt')?.toString()).toBe('existing');
    expect(short.server.commands.filter(command => command.startsWith('STOR '))).toHaveLength(1);

    const exact = await spawnFakeFtp({ dirs: ['/deep-student-sync'] });
    ftpServers.push(exact.server);
    const checksum = await fakeStorage(exact).putFile('a.txt', local);
    expect(checksum).toBe(createHash('sha256').update('hello').digest('hex'));
    expect(exact.server.files.get('/deep-student-sync/a.txt')?.toString()).toBe('hello');
  });

  it('hashes the bytes that actually entered STOR when a source is replaced before transfer', async () => {
    const local = join(await tempDir(), 'notes.zip');
    await writeFile(local, 'first');
    const server = await spawnFakeFtp({ dirs: ['/deep-student-sync'] });
    ftpServers.push(server.server);
    const checksum = await fakeStorage(server).putFile('notes.zip', local, done => {
      if (!done) writeFileSync(local, 'newer');
    });
    expect(server.server.files.get('/deep-student-sync/notes.zip')?.toString()).toBe('newer');
    expect(checksum).toBe(createHash('sha256').update('newer').digest('hex'));
  });

  it('read_paths_never_create_directories', async () => {
    const { server, host, port } = await spawnFakeFtp({
      files: { '/deep-student-sync/a.txt': 'hello' },
    });
    ftpServers.push(server);
    const storage = fakeStorage({ host, port });

    expect(Buffer.from((await storage.get('a.txt'))!).toString()).toBe('hello');
    const info = await storage.stat('a.txt');
    expect(info).toMatchObject({ key: 'a.txt', size: 5, lastModified: '2026-01-01T12:00:00Z' });
    await storage.list('');
    expect(server.commands.filter(command => command.startsWith('MKD '))).toEqual([]);
  });

  it('rechecks the live index after staging before an FTP rename and preserves a concurrent update', async () => {
    const path = '/deep-student-sync/state.json';
    const { server, host, port } = await spawnFakeFtp({
      files: { [path]: 'prior' },
      intercept: (command, ftp) => {
        // The verified publication has a temporary key of its own. Intervene
        // only on the SIZE of the final PUT's temporary upload.
        if (/^SIZE state\.json\.tmp-[a-f0-9]{32}$/.test(command)) ftp.files.set(path, Buffer.from('peer'));
        return null;
      },
    });
    ftpServers.push(server);
    const storage = fakeStorage({ host, port });
    await expect(verifiedPublish(storage, {
      key: 'state.json', maxBytes: 1024, recovery: 'KeepTmp',
      beforeFinalPut: async current => {
        if (current && Buffer.from(current).toString() !== 'prior') throw new CloudStorageError('Conflict', 'changed index');
      },
    }, Buffer.from('mine'))).rejects.toThrow('changed index');
    const size = server.commands.findIndex(command => /^SIZE state\.json\.tmp-[a-f0-9]{32}$/.test(command));
    expect(size).toBeGreaterThan(0);
    expect(server.commands.indexOf('RETR state.json')).toBeGreaterThan(size);
    expect(server.commands).not.toContain('RNTO state.json');
    expect(server.files.get(path)?.toString()).toBe('peer');
    const staged = server.commands[size]!.slice('SIZE '.length);
    expect(server.files.get('/deep-student-sync/' + staged)?.toString()).toBe('mine');
    expect(server.commands).not.toContain('DELE ' + staged);
  });

  it('get_file_downloads_through_the_data_channel_and_checks_the_size', async () => {
    const dir = await tempDir();
    const dest = join(dir, 'a.txt');
    const { server, host, port } = await spawnFakeFtp({
      files: { '/deep-student-sync/a.txt': 'hello' },
    });
    ftpServers.push(server);
    const storage = fakeStorage({ host, port });

    const checksum = await storage.getFile('a.txt', dest);
    expect(server.commands.filter(command => command.startsWith('USER '))).toHaveLength(1);
    expect(checksum).toBe(createHash('sha256').update('hello').digest('hex'));
    expect(await readFile(dest, 'utf8')).toBe('hello');
    expect(server.commands.some(command => command === 'RETR a.txt')).toBe(true);
  });

  it.each(['open error', 'stat error', 'path error', 'path cancellation', 'truncate error', 'truncate after reset', 'reset error', 'cancellation'])('closes an unread FTP download on %s without replaying RETR', async reason => {
    const dir = await tempDir();
    const dest = join(dir, 'lesson.txt');
    await writeFile(dest, 'previous');
    const hash = createHash('sha256').update('hello').digest('hex');
    const path = contentKeyedPartPath(dest, hash);
    const reserve = () => reserveDownloadPart(dest, path, 'book', hash);
    const prefix = await reserve();
    await writeDownload(prefix.path, 'hel', prefix.verify);
    await prefix.pause();
    const part = await reserve();
    expect(part.path).toBe(path);
    expect((await part.check()).size).toBe(3);

    const cancel = new AbortController();
    setCancelToken(cancel.signal);
    let stalled = true;
    const ftp = await spawnFakeFtp({
      files: { '/deep-student-sync/book': 'hello' },
      intercept(command, server) {
        if (!stalled) return null;
        // Keep the passive socket open without sending a body or a completion reply.
        if (command === 'RETR book') return { code: 150, text: 'Opening data connection' };
        if (command === 'QUIT') {
          // Drop only the control connection. A replay would now succeed.
          for (const peer of server['sockets']) if (peer.localPort === ftp.port) peer.destroy();
          stalled = false;
        }
        return null;
      },
    });
    ftpServers.push(ftp.server);
    const disk = localFs();
    const fault = Object.assign(new Error(reason), { code: 'EIO' });
    let resets = 0, closes = 0;
    const beforeReset = ['open error', 'stat error', 'path error', 'path cancellation'].includes(reason);
    const keptPrefix = beforeReset || reason === 'truncate error';
    const fail = (): never => {
      // A second RETR would succeed, concealing the first local error.
      stalled = false;
      throw fault;
    };
    setLocalFs({ ...disk, async lstat(name) {
      if (stalled && name === path && (reason === 'path error' || reason === 'path cancellation')) {
        if (reason === 'path cancellation') cancel.abort();
        fail();
      }
      return disk.lstat(name);
    }, async open(name, flags, mode) {
      if (name === path && flags === 'r+' && reason === 'open error' && stalled) fail();
      const file = await disk.open(name, flags, mode);
      if (name !== path || flags !== 'r+') return file;
      let reset = false;
      return { ...file,
        async truncate(size) {
          resets++;
          if (stalled && reason === 'truncate error') fail();
          await file.truncate!(size);
          if (stalled && reason === 'truncate after reset') fail();
          reset = true;
        },
        async close() {
          closes++;
          await file.close();
        },
        async stat() {
          if (stalled && reason === 'stat error') fail();
          if (!reset) return file.stat();
          reset = false;
          if (reason === 'reset error') throw fault;
          cancel.abort();
          return file.stat();
        },
      };
    } });
    try {
      const result = await fakeStorage(ftp).getFile('book', path, hash, null, part.verify).catch(error => error);
      expect(ftp.server.commands.filter(line => line === 'RETR book')).toHaveLength(1);
      expect(ftp.server.commands).not.toContain('QUIT');
      expect(resets).toBe(beforeReset ? 0 : 1);
      expect(closes).toBe(reason === 'open error' ? 0 : 1);
      if (reason !== 'cancellation' && reason !== 'path cancellation') {
        expect(result).toBeInstanceOf(DownloadWriteError);
        expect(result.cause).toBe(fault);
      } else expect(result).toMatchObject({ message: '云同步已取消' });
      await expect.poll(() => ftp.server['sockets'].size).toBe(0);
    } finally {
      setLocalFs(disk);
      clearCancelToken();
    }
    expect((await part.check()).size).toBe(keptPrefix ? 3 : 0);
    if (keptPrefix) expect(await readFile(part.path, 'utf8')).toBe('hel');
    await part.pause();
    expect(await readFile(dest, 'utf8')).toBe('previous');
    if (!keptPrefix) expect(await readdir(dir)).toEqual(['lesson.txt']);

    stalled = false;
    const next = await reserve();
    expect(next.path).toBe(path);
    expect((await next.check()).size).toBe(keptPrefix ? 3 : 0);
    expect(await fakeStorage(ftp).getFile('book', next.path, hash, null, next.verify)).toBe(hash);
    await persistDownload(next.path, dest, () => next.check(hash));
    expect(await readFile(dest, 'utf8')).toBe('hello');
    expect(await readdir(dir)).toEqual(['lesson.txt']);
  });

  it('does not repeat a completed download if the server disconnects during QUIT', async () => {
    const dest = join(await tempDir(), 'lesson.txt');
    const ftp = await spawnFakeFtp({
      files: { '/deep-student-sync/book': 'hello' },
      intercept(command, server) {
        if (command === 'QUIT') for (const peer of server['sockets']) peer.destroy();
        return null;
      },
    });
    ftpServers.push(ftp.server);
    const hash = createHash('sha256').update('hello').digest('hex');
    await expect(fakeStorage(ftp).getFile('book', dest, hash)).resolves.toBe(hash);
    expect(ftp.server.commands.filter(line => line === 'RETR book')).toHaveLength(1);
    expect(ftp.server.commands).toContain('QUIT');
    expect(await readFile(dest, 'utf8')).toBe('hello');
  });

  it('keeps a reserved file owned across repeated interruptions before publishing an FTP download', async () => {
    const dir = await tempDir();
    const dest = join(dir, 'lesson.txt');
    await writeFile(dest, 'previous');
    const checksum = createHash('sha256').update('hello').digest('hex');
    const { server, host, port } = await spawnFakeFtp({ files: { '/deep-student-sync/a.txt': 'hello' } });
    ftpServers.push(server);
    const storage = fakeStorage({ host, port });
    const preferred = contentKeyedPartPath(dest, checksum);
    for (let attempt = 0; attempt < 5; attempt++) {
      const part = await reserveDownloadPart(dest, preferred, 'a.txt', checksum);
      const actual = await getFileWithOptionalResume(storage, 'a.txt', part.path, checksum, null, {
        ...part, assertActive: () => {},
      });
      expect(actual).toBe(checksum);
      expect(await readFile(dest, 'utf8')).toBe('previous');
      expect(await readFile(part.path, 'utf8')).toBe('hello');
      if (attempt < 4) await part.pause(actual);
      else await persistDownload(part.path, dest);
    }
    expect(await readFile(dest, 'utf8')).toBe('hello');
    expect(await readdir(dir)).toEqual(['lesson.txt']);
  });

  it('does not truncate a reservation replaced before an FTP write', async () => {
    const dir = await tempDir();
    const dest = join(dir, 'lesson.txt');
    const { server, host, port } = await spawnFakeFtp({ files: { '/deep-student-sync/a.txt': 'hello' } });
    ftpServers.push(server);
    const storage = fakeStorage({ host, port });
    const part = await reserveDownloadPart(dest, contentKeyedPartPath(dest, 'unknown'), 'a.txt', null);
    const note = join(dir, 'note');
    await writeFile(note, 'memo');
    // Switch the directory entry after admission but before the data channel opens.
    let moved = false;
    await expect(getFileWithOptionalResume(storage, 'a.txt', part.path, null, null, {
      ...part,
      async check() {
        const result = await part.check();
        if (!moved) { moved = true; await rename(note, part.path); }
        return result;
      },
      assertActive: () => {},
    })).rejects.toThrow('下载断点已被替换');
    expect(moved).toBe(true);
    expect(server.commands.filter(line => line === 'RETR a.txt')).toHaveLength(1);
    expect(server.commands).not.toContain('QUIT');
    expect(await readFile(part.path, 'utf8')).toBe('memo');
  });

  it.each([
    'swap', 'swap between chunks', 'edit', 'finish', 'finish and close', 'transport',
    'short edit', 'short swap', 'short success', 'swap before EOF', 'edit before EOF',
    'same before EOF', 'same before reset', 'same before reply', 'same between chunks',
    'direct same before reset', 'direct same before reply', 'short same',
    'three same', 'three normal', 'short three same', 'short three normal',
    'swap before reset', 'edit before reset', 'swap before reply', 'edit before reply',
  ])(
    'distinguishes a local download change from an interrupted FTP stream (%s)', async mode => {
      const dir = await tempDir(), dest = join(dir, 'lesson.txt'), other = join(dir, 'edit');
      await writeFile(dest, 'previous');
      const checksum = createHash('sha256').update('hello').digest('hex');
      const part = await reserveDownloadPart(dest, contentKeyedPartPath(dest, checksum), 'book', checksum);
      await writeDownload(part.path, 'hel', part.verify);
      const quit = vi.fn(), close = vi.fn(), destroy = vi.fn();
      const sameLength = mode.includes('same');
      const edited = mode.endsWith('before reply') ? 'notes' : 'me';
      const replace = async () => {
        if (sameLength) return writeFile(part.path, edited);
        if (mode.includes('edit')) return writeFile(part.path, mode === 'short edit' ? 'he123' : 'my-own-content');
        await writeFile(other, 'memo');
        await rename(other, part.path);
      };
      const finalize = vi.fn(async () => {
        if (mode.endsWith('before reply')) { await replace(); throw new Error('connection reset'); }
      });
      const fault = new Error('failed to confirm the open file');
      const retr = vi.fn(async () => ({
        socket: { destroy }, finalize,
        stream: (async function* () {
          if (retr.mock.calls.length === 1) {
            if (mode.includes('three')) {
              yield Buffer.from('h');
              if (mode.startsWith('short')) yield Buffer.from('ello');
              else {
                yield Buffer.from('e');
                if (sameLength) await replace();
                yield Buffer.from('llo');
              }
              return;
            }
            if (mode === 'transport') { yield Buffer.from('he'); throw new Error('connection reset'); }
            if (mode.endsWith('between chunks')) yield Buffer.from('he');
            if (mode.endsWith('before reset') || mode.endsWith('before EOF')) {
              yield Buffer.from('he');
              await replace();
              if (mode.endsWith('before reset')) throw new Error('connection reset');
              return;
            }
            if (mode === 'swap' || mode.endsWith('between chunks') || mode === 'edit') await replace();
          }
          yield Buffer.from(mode.endsWith('between chunks') ? 'llo' : 'hello');
        })(),
      }));
      const ftp = storage();
      Object.assign(ftp, { createClient: async () => ({
        cwd: async () => {}, quit, close, sizeOrMissing: async () => 5, retr,
      }) });
      const disk = localFs();
      let opens = 0, closes = 0, writes = 0;
      // Model a filesystem on which successive writes share one clock tick.
      const stamp = <T extends object>(info: T): T => sameLength && writes > 0
        ? Object.create(info, { ctimeMs: { value: 1 } }) : info;
      setLocalFs({ ...disk,
        async lstat(name) {
          const info = await disk.lstat(name);
          return name === part.path ? stamp(info) : info;
        }, async open(name, flags, options) {
        const file = await disk.open(name, flags, options);
        if (name !== part.path || flags !== 'r+') return file;
        opens++;
        let pending = false;
        return {
          ...file,
          async write(data, offset, length, position) {
            pending = ++writes === (mode.includes('three') ? 2 : 1) && mode.startsWith('short');
            return file.write(data, offset, pending ? (mode.includes('three') ? 1 : 2) : length, position);
          },
          async stat() {
            const info = await file.stat();
            if (pending) {
              pending = false;
              if (mode !== 'short success' && !mode.endsWith('normal')) await replace();
            }
            return stamp(info);
          },
          async close() {
            closes++;
            await file.close();
            if (mode === 'finish and close') throw new Error('close failed');
          },
        };
      } });
      const success = mode === 'transport' || mode === 'short success' || mode.endsWith('normal');
      try {
        const download = mode.startsWith('direct')
          ? ftp.getFile('book', part.path, checksum, null, part.verify)
          : getFileWithOptionalResume(ftp, 'book', part.path, checksum, null, {
          ...part, assertActive() {},
          async verify(opened, start) {
            const writer = await part.verify(opened, start);
            return mode.startsWith('finish') && writer ? { ...writer, finish() { throw fault; } } : writer;
          },
        });
        if (success) {
          await expect(download).resolves.toBe(checksum);
          expect(await readFile(part.path, 'utf8')).toBe('hello');
          expect((await disk.stat(part.path)).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
        } else {
          const error = await failure(download);
          expect(error).toBeInstanceOf(DownloadWriteError);
          if (mode.startsWith('finish')) expect(error.cause).toBe(fault);
          else {
            const expected = sameLength ? edited : mode === 'short edit' ? 'he123' : mode.includes('edit') ? 'my-own-content' : 'memo';
            expect(await readFile(part.path, 'utf8')).toBe(expected);
          }
        }
      } finally { setLocalFs(disk); }
      const retry = mode === 'transport';
      expect(retr).toHaveBeenCalledTimes(retry ? 2 : 1);
      if (mode.includes('three')) expect(writes).toBe(success ? 3 : 2);
      else if (sameLength || mode.startsWith('short')) expect(writes).toBe(success ? 2 : 1);
      expect(quit).toHaveBeenCalledTimes(Number(success));
      expect(finalize).toHaveBeenCalledTimes(Number(success || mode.endsWith('before reply')));
      expect(closes).toBe(opens);
      expect(opens).toBe(retry ? 2 : 1);
      expect(await readFile(dest, 'utf8')).toBe('previous');
    },
  );

  it('rejects an equal-length edit before the FTP completion reply', async () => {
    const dest = join(await tempDir(), 'lesson.txt');
    await writeFile(dest, 'previous');
    const bytes = Buffer.from('hello');
    const checksum = createHash('sha256').update(bytes).digest('hex');
    const part = await reserveDownloadPart(dest, contentKeyedPartPath(dest, checksum), 'book', checksum);
    const ftp = Object.assign(storage(), { createClient: async () => ({
      cwd: async () => {}, quit: async () => {}, sizeOrMissing: async () => bytes.length,
      retr: async () => ({ stream: chunksOf(bytes), finalize: async () => { await writeFile(part.path, 'notes'); } }),
    }) });
    await expect(getFileWithOptionalResume(ftp, 'book', part.path, checksum, null, {
      ...part, assertActive() {},
    })).rejects.toThrow('替换');
    expect(await readFile(dest, 'utf8')).toBe('previous');
    expect(await readFile(part.path, 'utf8')).toBe('notes');
  });

  it('stream_to_file_accepts_exact_size_and_returns_sha256', async () => {
    const data = Uint8Array.from({ length: 10_000 }, (_, index) => index % 251);
    const dir = await tempDir();
    const dest = join(dir, 'exact.bin');

    const checksum = await streamToFile(chunksOf(data), dest, data.byteLength, null);

    expect(checksum).toBe(createHash('sha256').update(data).digest('hex'));
    expect(new Uint8Array(await readFile(dest))).toEqual(data);
  });

  it('stream_to_file_rejects_truncated_stream', async () => {
    const data = Uint8Array.from({ length: 4_096 }, (_, index) => index % 251);
    const dir = await tempDir();
    const dest = join(dir, 'truncated.bin');

    const error = await streamToFile(chunksOf(data), dest, 10_000, null).catch(caught => caught);
    expect(error).toBeInstanceOf(CloudStorageError);
    expect(error.message).toContain('下载不完整');
  });

  it('stream_to_file_rejects_oversized_stream', async () => {
    const data = new Uint8Array(8_192).fill(0x5a);
    const dir = await tempDir();
    const dest = join(dir, 'oversized.bin');

    const error = await streamToFile(chunksOf(data), dest, 1_024, null).catch(caught => caught);
    expect(error).toBeInstanceOf(CloudStorageError);
    expect(error.message).toContain('下载不完整');
  });

  it('stream_to_file_aborts_oversized_stream_midway', async () => {
    const data = new Uint8Array(8 * 1024 * 1024).fill(0x42);
    const dir = await tempDir();
    const dest = join(dir, 'flood.bin');

    const error = await streamToFile(chunksOf(data, 64 * 1024), dest, 1_024, null).catch(caught => caught);
    expect(error.message).toContain('下载不完整');

    const written = (await stat(dest)).size;
    expect(written).toBeLessThanOrEqual(1_024 + 64 * 1024);
  });

  it('with_retry_does_not_retry_budget_exceeded_errors', async () => {
    const budgetError = (): CloudStorageError =>
      ensureDeclaredLenWithinBudget('FTP', 'changes/huge.bin', Number.MAX_SAFE_INTEGER, 4_096) as never;
    const captured = (() => {
      try { budgetError(); } catch (error) { return error as CloudStorageError; }
      throw new Error('declared length over budget must throw');
    })();
    expect(captured.message).toContain('超出调用方内存预算');
    expect(ensureDeclaredLenWithinBudget).toBeTypeOf('function');

    let attempts = 0;
    const error = await withRetry(async () => {
      attempts += 1;
      throw captured;
    }).catch(caught => caught);
    expect(error.message).toContain('超出调用方内存预算');
    expect(attempts).toBe(1);

    let retried = 0;
    const plain = await withRetry(async () => {
      retried += 1;
      throw new CloudStorageError('Network', 'FTP 下载不完整：服务端声明 10 字节，实际收到 4 字节');
    }).catch(caught => caught);
    expect(plain.message).toContain('下载不完整');
    expect(retried).toBe(3);
  });

  it('transfer_timeout_scales_with_size', () => {
    expect(transferTimeoutMs(0)).toBe(120_000);
    expect(transferTimeoutMs(64 * 1024 * 120)).toBe(240_000);
  });
});

it('preserves an occupied temporary name when STOR is rejected', async () => {
  let occupied = '';
  const ftp = await spawnFakeFtp({
    intercept(command, server) {
      if (!command.startsWith('STOR ')) return null;
      occupied = '/deep-student-sync/' + command.slice(5);
      server.addFile(occupied, 'foreign');
      return { code: 553, text: 'Name already in use' };
    },
  });
  ftpServers.push(ftp.server);
  await expect(fakeStorage(ftp).put('index', Buffer.from('new'))).rejects.toThrow('553');
  expect(ftp.server.files.get(occupied)?.toString()).toBe('foreign');
  expect(ftp.server.commands.some(line => line.startsWith('DELE '))).toBe(false);
});

it('rejects a same-length replacement of the guarded FTP staging file before rename', async () => {
  const path = '/deep-student-sync/index';
  let staged = '';
  const ftp = await spawnFakeFtp({
    files: { [path]: 'old' },
    intercept(command, server) {
      if (command.startsWith('SIZE index.tmp-')) {
        staged = '/deep-student-sync/' + command.slice(5);
        server.addFile(staged, 'peer');
      }
      return null;
    },
  });
  ftpServers.push(ftp.server);
  await expect(fakeStorage(ftp).putWithFinalCheck('index', Buffer.from('ours'), 4, async () => {}))
    .rejects.toThrow('暂存对象已更换');
  expect(ftp.server.files.get(path)?.toString()).toBe('old');
  expect(ftp.server.files.get(staged)?.toString()).toBe('peer');
  expect(ftp.server.commands.some(line => /^(RNFR|RNTO|DELE) /.test(line))).toBe(false);
});

it('interrupts an outstanding STOR reply when the initiating sync is cancelled and replaced', async () => {
  const old = new AbortController();
  setCancelToken(old.signal);
  const ftp = await spawnFakeFtp({
    files: { '/deep-student-sync/index': 'old' },
    endDataWithoutReply: command => command.startsWith('STOR ') ? () => {
      old.abort();
      setCancelToken(new AbortController().signal);
    } : undefined,
  });
  ftpServers.push(ftp.server);
  await expect(fakeStorage(ftp).put('index', Buffer.from('ours'))).rejects.toThrow('已取消');
  expect(ftp.server.files.get('/deep-student-sync/index')?.toString()).toBe('old');
  expect(ftp.server.commands.filter(line => line.startsWith('STOR '))).toHaveLength(1);
  expect(ftp.server.commands.some(line => /^(RNFR|RNTO|DELE) /.test(line))).toBe(false);
}, 3000);

it('reports an unconfirmed RNTO when cancellation interrupts a guarded rename', async () => {
  const cancel = new AbortController();
  setCancelToken(cancel.signal);
  const ftp = await spawnFakeFtp({
    intercept(command) {
      if (command !== 'RNTO index') return null;
      cancel.abort();
      return { code: 350, text: 'Pending' };
    },
  });
  ftpServers.push(ftp.server);
  await expect(fakeStorage(ftp).putWithFinalCheck('index', Buffer.from('ours'), 0, async () => {}))
    .rejects.toThrow(/E_VERIFIED_PUBLISH_UNCONFIRMED.*核对远端/);
  expect(ftp.server.commands.filter(line => line === 'RNTO index')).toHaveLength(1);
});

it.each(['RETR', 'MLSD', 'LIST'])('closes a stalled FTP data stream during %s when the sync stops', async verb => {
  const cancel = new AbortController();
  vi.useFakeTimers({ toFake: ['Date'] });
  const lease = await acquireSyncTargetLeaseWithTtl(new MemoryStorage(), 'device', 60_000);
  const signal = verb === 'RETR' ? lease.lossSignal : cancel.signal;
  setCancelToken(signal);
  const closed = vi.fn();
  const sent = vi.fn();
  const ftp = await spawnFakeFtp({
    files: { '/deep-student-sync/index': 'old' },
    mlsdStatus: verb === 'LIST' ? 502 : undefined,
    stallData: line => line.startsWith(verb + ' ') ? channel => {
      channel.on('close', closed);
      channel.resume();
      channel.write('x', sent);
    } : undefined,
  });
  ftpServers.push(ftp.server);
  try {
    const storage = fakeStorage(ftp);
    const run = failure(verb === 'RETR'
      ? storage.putWithFinalCheck('index', Buffer.from('ours'), 3, async () => {})
      : storage.list(''));
    await vi.waitFor(() => expect(sent).toHaveBeenCalled());
    if (verb === 'RETR') {
      vi.setSystemTime(Date.now() + 60_001);
      expect(lease.heartbeatFailure()).toMatchObject({ message: '租约已过期' });
    } else cancel.abort();
    setCancelToken(new AbortController().signal);
    await vi.waitFor(() => expect(closed).toHaveBeenCalled());
    expect(await run).toMatchObject({ message: '云同步已取消' });
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    expect(ftp.server.files.get('/deep-student-sync/index')?.toString()).toBe('old');
    expect(ftp.server.commands.some(line => /^(RNFR|RNTO|DELE) /.test(line))).toBe(false);
  } finally { clearCancelToken(); await lease.release(); }
}, 3000);

it('cancels a pending FTP control connection before the server responds', async () => {
  const cancel = new AbortController();
  setCancelToken(cancel.signal);
  const ftp = await spawnFakeFtp();
  ftpServers.push(ftp.server);
  // Keep the real socket pending without relying on a remote address or a network timeout.
  const connect = vi.spyOn(Socket.prototype, 'connect').mockImplementationOnce(function (this: Socket) {
    return this;
  });
  try {
    const run = failure(fakeStorage(ftp).put('index', Buffer.from('ours')));
    const socket = connect.mock.instances[0]!;
    expect(socket.listenerCount('connect')).toBeGreaterThan(0);
    cancel.abort();
    setCancelToken(new AbortController().signal);
    await vi.waitFor(() => expect(socket.destroyed).toBe(true));
    expect(await run).toMatchObject({ message: '云同步已取消' });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(getEventListeners(cancel.signal, 'abort')).toHaveLength(0);
  } finally { connect.mockRestore(); }
}, 3000);

it.each(['TLS handshake', 'login reply'])('interrupts the FTP control %s on lease loss', async phase => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const lease = await acquireSyncTargetLeaseWithTtl(new MemoryStorage(), 'device', 60_000);
  setCancelToken(lease.lossSignal);
  const secure = phase === 'TLS handshake';
  const waiting = vi.fn(), closed = vi.fn();
  const command = secure ? 'AUTH TLS' : 'USER user';
  const ftp = await spawnFakeFtp({
    stallControl: line => line === command ? channel => {
      channel.once('close', closed);
      if (secure) {
        // After AUTH TLS, the next bytes belong to the handshake, not the command parser.
        channel.removeAllListeners('data');
        channel.once('data', () => waiting());
        channel.write('234 AUTH TLS\r\n');
      } else waiting();
    } : undefined,
  });
  ftpServers.push(ftp.server);
  try {
    const run = failure(fakeStorage(ftp, 'sync', secure).put('index', Buffer.from('ours')));
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
    vi.setSystemTime(Date.now() + 60_001);
    expect(lease.heartbeatFailure()).toMatchObject({ message: '租约已过期' });
    setCancelToken(new AbortController().signal);
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    expect(await run).toMatchObject({ message: '云同步已取消' });
    expect(ftp.server.commands).toEqual([command]);
    expect(getEventListeners(lease.lossSignal, 'abort')).toHaveLength(0);
  } finally { clearCancelToken(); await lease.release(); }
}, 3000);

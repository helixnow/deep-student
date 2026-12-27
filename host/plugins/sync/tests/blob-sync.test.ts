import { writeDownload } from './local-runtime-fixture.ts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { createBackupCrypto } from '../../../platform/secrets/backup-crypto.ts';
import { createPayloadCodec } from '../src/payload.ts';
import { syncVfsBlobs, downloadBlobsManifest, publishBlobManifest, type BlobSyncOptions } from '../src/blob-sync.ts';
import { deviceIdShortHash, type CloudStorage, type VerifyDownloadReservation } from '../../sync-providers/api.ts';
import { providerService } from '../../sync-providers/index.ts';
import { spawnFakeFtp } from '../../../testing/__fixtures__/fake-ftp.ts';

const roots: string[] = [];
function directory() { const root = mkdtempSync(join(tmpdir(), 'sync-blobs-')); roots.push(root); return root; }
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

it('file_e2ee_blob_roundtrip_rejection_and_migration / file_and_snapshot_keys_are_neutral_ids (active blobs manifest)', async () => {
  const real = createBackupCrypto();
  const backup = { ...real, createFileCipherSession: (pw: string) => real.createFileCipherSession(pw, { mCost: 8, tCost: 1, pCost: 1 }) };
  const files = new Map<string, Uint8Array>();
  const cloud = {
    get: async (key: string) => files.get(key) ?? null,
    put: async (key: string, bytes: Uint8Array) => { files.set(key, bytes.slice()); },
    listOutcome: async (prefix: string) => ({ files: [...files].filter(([key]) => key.startsWith(prefix)).map(([key, bytes]) => ({ key, size: bytes.length })), truncated: false }),
    stat: async (key: string) => files.has(key) ? { key, size: files.get(key)!.length } : null,
    putFile: async (key: string, path: string) => { const bytes = readFileSync(path); files.set(key, bytes); return sha(bytes); },
    supportsResumableDownload: () => false,
    getFile: async (key: string, path: string, expected: string) => {
      const bytes = files.get(key)!;
      if (sha(bytes) !== expected) throw new Error('checksum mismatch');
      mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes); return sha(bytes);
    },
    providerName: () => 'memory',
    instanceBindingHint: () => 'blob-tests',
  } as unknown as CloudStorage;
  async function options(deviceId: string): Promise<BlobSyncOptions> {
    return { deviceId, codec: await createPayloadCodec(backup, 'shared-pw'), isCancelled: () => false,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      tombstones: { downloadBlobTombstones: async () => ({ entries: {}, updated_at: '' }) },
    };
  }
  const a = await options('device-file-path'), b = await options('b'), c = await options('c');
  const dirA = directory(), dirB = directory(), dirC = directory();
  const bytes = Buffer.from('blob payload for e2ee'); const hash = sha(bytes); const rel = `${hash.slice(0, 2)}/${hash}.pdf`;
  mkdirSync(dirname(join(dirA, rel)), { recursive: true }); writeFileSync(join(dirA, rel), bytes);
  try {
    const stale = await downloadBlobsManifest(cloud, b);
    expect(await syncVfsBlobs(cloud, dirA, 'Upload', a)).toEqual({ uploaded: 1, downloaded: 0, upload_failures: [], download_failures: [] });
    // mod.rs:13779-13797: the active half of file_and_snapshot_keys_are_neutral_ids.
    const manifestKey = [...files.keys()].find(key => key.startsWith('data_governance/file_manifests/blobs/'))!;
    expect(manifestKey.startsWith('data_governance/file_manifests/blobs/')).toBe(true);
    expect(manifestKey.endsWith('.json')).toBe(true);
    const fileName = manifestKey.split('/').at(-1)!;
    expect(fileName).toHaveLength(36 + '.json'.length);
    expect(manifestKey).not.toContain(a.deviceId);
    expect(manifestKey).not.toContain(deviceIdShortHash(a.deviceId));
    expect(fileName).not.toMatch(/^\d{13}/u);
    const key = `data_governance/blobs/${rel}`; const object = files.get(key)!;
    expect(real.isEncryptedBackup(object)).toBe(true);
    const entry = (await downloadBlobsManifest(cloud, a)).entries.get(hash)!;
    expect(entry.cipher_sha256).toBe(sha(object)); expect(entry.cipher_size).toBe(BigInt(object.length)); expect(entry.size).toBe(BigInt(bytes.length));
    // Another client scanned before A finished. A's shared blob must remain
    // readable by a third device even though a fresh encryption has a new nonce.
    const staleRoot = directory();
    mkdirSync(dirname(join(staleRoot, rel)), { recursive: true });
    writeFileSync(join(staleRoot, rel), bytes);
    expect((await syncVfsBlobs(cloud, staleRoot, 'Upload', b, null, new Set(), new Map(), stale)).uploaded).toBe(0);
    expect(files.get(key)).toEqual(object);
    expect(await syncVfsBlobs(cloud, dirB, 'Download', b)).toEqual({ uploaded: 0, downloaded: 1, upload_failures: [], download_failures: [] });
    expect(readFileSync(join(dirB, rel))).toEqual(bytes);
    const corrupt = object.slice(); corrupt[corrupt.length - 1]! ^= 255; files.set(key, corrupt);
    const rejected = await syncVfsBlobs(cloud, dirC, 'Download', c);
    expect(rejected.download_failures).toEqual([hash]); expect(existsSync(join(dirC, rel))).toBe(false);
    files.set(key, object);
    const legacy = Buffer.from('legacy plaintext blob'); const legacyHash = sha(legacy); const legacyRel = `${legacyHash.slice(0, 2)}/${legacyHash}.pdf`;
    const legacyKey = `data_governance/blobs/${legacyRel}`; files.set(legacyKey, legacy);
    const manifest = await downloadBlobsManifest(cloud, a);
    manifest.entries.set(legacyHash, { relative_path: legacyRel, size: BigInt(legacy.length), updated_at: '2026-01-01T00:00:00Z', cipher_sha256: null, cipher_size: null });
    await publishBlobManifest(cloud, manifest, a);
    expect((await syncVfsBlobs(cloud, dirB, 'Download', b)).download_failures).toEqual([legacyHash]);
    expect(existsSync(join(dirB, legacyRel))).toBe(false);
    mkdirSync(dirname(join(dirA, legacyRel)), { recursive: true }); writeFileSync(join(dirA, legacyRel), legacy);
    expect((await syncVfsBlobs(cloud, dirA, 'Upload', a)).uploaded).toBe(1);
    expect(real.isEncryptedBackup(files.get(legacyKey)!)).toBe(true);
    expect((await downloadBlobsManifest(cloud, a)).entries.get(legacyHash)!.cipher_sha256).not.toBeNull();
    expect(await syncVfsBlobs(cloud, dirB, 'Download', b)).toEqual({ uploaded: 0, downloaded: 1, upload_failures: [], download_failures: [] });
    expect(readFileSync(join(dirB, legacyRel))).toEqual(legacy);
  } finally { a.codec.dispose(); b.codec.dispose(); c.codec.dispose(); }
});

async function transferFixture() {
  const root = directory(), bytes = Buffer.from('attachment'), hash = sha(bytes);
  const rel = `${hash.slice(0, 2)}/${hash}.bin`, path = join(root, rel);
  const options: BlobSyncOptions = {
    deviceId: 'device', codec: await createPayloadCodec(undefined, null), isCancelled: () => false,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    tombstones: { downloadBlobTombstones: async () => ({ entries: {}, updated_at: '' }) },
  };
  const cloud = {
    get: async () => null, listOutcome: async () => ({ files: [], truncated: false }),
    put: vi.fn(), putFile: vi.fn(), stat: vi.fn(async () => ({ size: bytes.length })),
    supportsResumableDownload: () => true, supportsManagedDownload: () => true, getFileResumable: vi.fn(),
  };
  return { options, cloud, storage: cloud as unknown as CloudStorage, root, bytes, hash, path, rel };
}

it.each(['transport', 'checksum', 'stat', 'cancel'])('does not replay a blob upload after a %s failure', async fault => {
  const { options, cloud, storage, root, bytes, hash, path } = await transferFixture();
  mkdirSync(dirname(path)); writeFileSync(path, bytes);
  let cancelled = false;
  options.isCancelled = () => cancelled;
  cloud.putFile.mockImplementation(async () => {
    if (fault === 'transport') throw new Error('connection closed');
    if (fault === 'cancel') cancelled = true;
    return fault === 'checksum' ? sha(Buffer.from('other')) : hash;
  });
  if (fault === 'stat') cloud.stat.mockRejectedValue(new Error('disconnected'));
  try {
    const outcome = await syncVfsBlobs(storage, root, 'Upload', options);
    expect(outcome.upload_failures).toEqual([hash]);
    expect(outcome.uploaded).toBe(0);
    expect(cloud.putFile).toHaveBeenCalledTimes(1);
    expect(cloud.stat).toHaveBeenCalledTimes(fault === 'stat' ? 1 : 0);
    expect(cloud.put).not.toHaveBeenCalled();
    expect(existsSync(cloud.putFile.mock.calls[0]![1])).toBe(false);
    expect(readFileSync(path)).toEqual(bytes);
  } finally { options.codec.dispose(); }
});

it('resumes a blob only on the next sync after three interrupted reads', async () => {
  const { options, cloud, storage, root, bytes, hash, path, rel } = await transferFixture();
  const manifest = { updated_at: '', entries: new Map([[hash, {
    relative_path: rel, size: BigInt(bytes.length), updated_at: '', cipher_sha256: null, cipher_size: null,
  }]]) };
  const download = () => syncVfsBlobs(storage, root, 'Download', options, null, undefined, undefined, manifest);
  cloud.getFileResumable.mockImplementation(async (_key: string, part: string, offset: number, _progress: unknown, verify: VerifyDownloadReservation) => {
    await writeDownload(part, bytes.subarray(offset, offset + 1), verify, offset);
    throw new Error('disconnected');
  });
  try {
    expect((await download()).download_failures).toEqual([hash]);
    expect(cloud.getFileResumable.mock.calls.map(call => call[2])).toEqual([0, 1, 2]);
    const part = cloud.getFileResumable.mock.calls[0]![1];
    expect(readFileSync(part)).toEqual(bytes.subarray(0, 3));
    expect(existsSync(path)).toBe(false);
    cloud.getFileResumable.mockImplementationOnce(async (_key: string, dest: string, offset: number, _progress: unknown, verify: VerifyDownloadReservation) => {
      await writeDownload(dest, bytes.subarray(offset), verify, offset);
      return offset;
    });
    expect((await download()).downloaded).toBe(1);
    expect(cloud.getFileResumable.mock.calls.at(-1)![2]).toBe(3);
    expect(readFileSync(path)).toEqual(bytes);
    expect(existsSync(part)).toBe(false);
  } finally { options.codec.dispose(); }
});

it.each(['decode', 'list'])('stops reading blob manifests immediately after lease loss during %s', async step => {
  const { options, storage, root } = await transferFixture();
  let lost = false;
  options.assertLeaseHealthy = () => { if (lost) throw new Error('lease expired'); };
  const decode = options.codec.decode.bind(options.codec);
  options.codec.decode = async bytes => {
    const decoded = await decode(bytes);
    if (step === 'decode') lost = true;
    return decoded;
  };
  const tombstones = vi.spyOn(options.tombstones, 'downloadBlobTombstones');
  const get = vi.spyOn(storage, 'get').mockResolvedValue(Buffer.from('{"entries":{},"updated_at":""}'));
  const list = vi.spyOn(storage, 'listOutcome').mockImplementation(async () => {
    lost = true;
    return { files: [{ key: 'next.json', size: 1, lastModified: '' }], truncated: false };
  });
  try {
    await expect(syncVfsBlobs(storage, root, 'Upload', options)).rejects.toThrow('lease expired');
    expect(get).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(step === 'decode' ? 0 : 1);
    expect(tombstones).not.toHaveBeenCalled();
  } finally { options.codec.dispose(); }
});

it.each([
  'normal', 'short', 'replaced', 'retry', 'replaced on retry', 'size refused', 'read refused',
  'short read', 'long read', 'cancel', 'lease loss',
])(
  'verifies staged FTP attachment bytes before publishing the blob manifest (%s)', async mode => {
    const { options, root, bytes, hash, path, rel } = await transferFixture();
    mkdirSync(dirname(path));
    writeFileSync(path, bytes);
    const name = hash + '.bin', target = '/sync/data_governance/blobs/' + rel;
    const other = Buffer.from(bytes);
    other[0] = other[0]! ^ 1;
    const retry = mode === 'retry' || mode === 'replaced on retry';
    const replaced = ['replaced', 'replaced on retry', 'size refused', 'read refused'].includes(mode);
    const read = mode !== 'short' && mode !== 'size refused';
    const changedRead = mode === 'short read' ? bytes.subarray(0, 3)
      : mode === 'long read' ? Buffer.concat([bytes, other]) : undefined;
    const success = mode === 'normal' || mode === 'retry';
    const stop = new AbortController();
    options.isCancelled = () => mode === 'cancel' && stop.signal.aborted;
    options.assertLeaseHealthy = () => {
      if (mode === 'lease loss' && stop.signal.aborted) throw new Error('lease expired');
    };
    const closed = vi.fn();
    const staged: string[] = [];
    const ftp = await spawnFakeFtp({
      files: { ...(retry ? {} : { [target]: bytes }), '/sync/data_governance/format.json': '{"format_version":4,"min_client":4}' },
      storeLimit: mode === 'short' ? 3 : undefined,
      intercept(line, server) {
        if (line.startsWith('STOR ' + name + '.tmp-')) staged.push(line.slice(5));
        if (line === 'RNTO ' + name && retry && staged.length === 1) return { code: 451, text: 'Try later' };
        if (line.startsWith('SIZE ' + name + '.tmp-') && replaced && staged.length === (retry ? 2 : 1)) {
          server.addFile(dirname(target) + '/' + line.slice(5), other);
          if (mode === 'size refused') return { code: 451, text: 'Size unavailable' };
        }
        if (line.startsWith('RETR ' + name + '.tmp-')) {
          if (mode === 'read refused') return { code: 451, text: 'Read failed' };
          if (changedRead) server.addFile(dirname(target) + '/' + line.slice(5), changedRead);
        }
        return null;
      },
      stallData: line => line.startsWith('RETR ' + name + '.tmp-') && (mode === 'cancel' || mode === 'lease loss')
        ? channel => {
          channel.on('close', closed);
          channel.resume();
          channel.write(bytes.subarray(0, 1), () => stop.abort());
        } : undefined,
    });
    providerService.setCancelToken(stop.signal, options.assertLeaseHealthy);
    try {
      const storage = await providerService.createStorage({
        provider: 'ftp', root: 'sync', ftp: { host: ftp.host, port: ftp.port, username: 'user', password: 'pass', useTls: false },
      });
      const run = syncVfsBlobs(storage, root, 'Upload', options);
      if (mode === 'lease loss') await expect(run).rejects.toThrow('lease expired');
      else expect(await run).toEqual({
        uploaded: success ? 1 : 0, downloaded: 0, upload_failures: success ? [] : [hash], download_failures: [],
      });
      if (mode === 'cancel' || mode === 'lease loss') await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());

      const { commands, files } = ftp.server;
      expect(staged).toHaveLength(retry ? 2 : 1);
      expect(new Set(staged).size).toBe(staged.length);
      const expected = staged.flatMap((temp, i) => [
        ...(i ? ['SIZE ' + name] : []),
        'STOR ' + temp, 'SIZE ' + temp, ...(read ? ['RETR ' + temp] : []),
        ...(i && success ? ['SIZE ' + name] : []),
        ...(success || (retry && i === 0) ? ['RNFR ' + temp, 'RNTO ' + name] : []),
      ]);
      if (success) expected.push('SIZE ' + name, 'MDTM ' + name, 'RETR ' + name);
      expect(commands.filter(line => line.includes(name))).toEqual(expected);
      for (const temp of staged) {
        const start = commands.indexOf('STOR ' + temp);
        const end = commands.indexOf('RETR ' + temp);
        if (read) expect(commands.slice(start, end + 1)).toEqual(['STOR ' + temp, 'SIZE ' + temp, 'EPSV', 'RETR ' + temp]);
      }
      expect(commands.some(line => line.startsWith('DELE '))).toBe(false);
      expect(readFileSync(path)).toEqual(bytes);
      expect(files.get(target)).toEqual(retry && !success ? undefined : bytes);
      const pending = [...files].filter(([key]) => key.startsWith(target + '.tmp-')).map(([, data]) => data);
      const last = replaced ? other : mode === 'short' ? bytes.subarray(0, 3) : changedRead ?? bytes;
      expect(pending).toEqual([...(retry ? [bytes] : []), ...(success ? [] : [last])]);
      const manifests = [...files].filter(([key]) => key.startsWith('/sync/data_governance/file_manifests/blobs/'));
      expect(commands.filter(line => /^RNTO .*\.json$/.test(line))).toHaveLength(success ? 1 : 0);
      expect(manifests).toHaveLength(success ? 1 : 0);
      if (success) expect(JSON.parse(manifests[0]![1].toString()).entries).toEqual({
        [hash]: expect.objectContaining({ size: bytes.length, relative_path: rel }),
      });
    } finally {
      providerService.clearCancelToken();
      options.codec.dispose();
      await ftp.server.close();
    }
  },
);

for (const attachment of [true, false]) {
  it.each([
    ['same', true], ['same', false], ['peer', true], ['peer', false], ['unreadable', true], ['unreadable', false],
  ] as const)('checks the FTP ' + (attachment ? 'attachment' : 'manifest') + ' after RNTO 451 (%s, progress %s)', async (mode, progress) => {
    const { options, root, bytes, hash, path, rel } = await transferFixture();
    mkdirSync(dirname(path));
    writeFileSync(path, bytes);
    const file = '/sync/data_governance/blobs/' + rel;
    const prefix = '/sync/data_governance/file_manifests/blobs/';
    let name = '', target = '', selected = '', current: Buffer | undefined;
    let refuseRead = mode === 'unreadable';
    const ftp = await spawnFakeFtp({
      files: { [file]: bytes, '/sync/data_governance/format.json': '{"format_version":4,"min_client":4}' },
      intercept(line, server) {
        if (line.startsWith('RNFR ')) selected = line.slice(5);
        if (!name && (attachment ? line === 'RNTO ' + hash + '.bin' : /^RNTO .*\.json$/.test(line))) {
          name = line.slice(5);
          target = attachment ? file : prefix + name;
          const staged = server.files.get(dirname(target) + '/' + selected)!;
          current = Buffer.from(staged);
          if (mode === 'peer') {
            if (attachment) current[0] = current[0]! ^ 1;
            else current = Buffer.from(staged.toString().replace('"size":10', '"size":11'));
          }
          server.addFile(target, current);
          return { code: 451, text: 'Try later' };
        }
        if (refuseRead && line === 'RETR ' + name) {
          refuseRead = false;
          return { code: 451, text: 'Try later' };
        }
        return null;
      },
    });
    try {
      const storage = await providerService.createStorage({
        provider: 'ftp', root: 'sync', ftp: { host: ftp.host, port: ftp.port, username: 'user', password: 'pass', useTls: false },
      });
      const report = vi.fn();
      const run = syncVfsBlobs(storage, root, 'Upload', options, progress ? report : null);
      const success = mode === 'same';
      if (!attachment && !success) await expect(run).rejects.toThrow('正式对象');
      else expect(await run).toMatchObject({ uploaded: success ? 1 : 0, upload_failures: success ? [] : [hash] });
      const { files, commands, errors } = ftp.server;
      expect(errors).toEqual([]);
      expect(name).not.toBe('');
      expect(files.get(target)).toEqual(current);
      const staged = [...files].filter(([path]) => path.startsWith(target + '.tmp-'));
      expect(staged).toHaveLength(1);
      expect(staged[0]![1]).toHaveLength(current!.length);
      expect(staged[0]![1].equals(current!)).toBe(mode !== 'peer');
      expect(commands.filter(line => line.startsWith('STOR ' + name + '.tmp-'))).toHaveLength(1);
      expect(commands.filter(line => line === 'RNTO ' + name)).toHaveLength(1);
      expect(commands.filter(line => line === 'RETR ' + name)).toHaveLength(success ? 2 : 1);
      expect(commands.some(line => line.startsWith('DELE '))).toBe(false);
      expect(report.mock.calls.map(([, done]) => done)).toEqual(progress ? [0, bytes.length] : []);
      expect([...files.keys()].filter(key => key.startsWith(prefix) && key.endsWith('.json')))
        .toHaveLength(attachment && !success ? 0 : 1);
      const next = await downloadBlobsManifest(storage, options);
      expect(next.entries.get(hash)?.size).toBe(attachment && !success ? undefined : mode === 'peer' ? 11n : 10n);
    } finally { options.codec.dispose(); await ftp.server.close(); }
  });
}

for (const subject of ['published attachment', 'staged manifest']) {
  it.each([
    ['normal', true], ['replaced', false], ['replaced', true],
    ['replaced on retry', false], ['replaced on retry', true],
    ['read refused', false], ['short read', true], ['long read', false],
    ['cancel', true], ['lease loss', false],
  ] as const)('checks the FTP ' + subject + ' before reporting success (%s, progress %s)', async (mode, progress) => {
    const { options, root, bytes, hash, path, rel } = await transferFixture();
    mkdirSync(dirname(path));
    writeFileSync(path, bytes);
    const file = '/sync/data_governance/blobs/' + rel, name = hash + '.bin';
    const prefix = '/sync/data_governance/file_manifests/blobs/';
    const attachment = subject === 'published attachment';
    const retry = mode === 'replaced on retry';
    const success = mode === 'normal';
    const stop = new AbortController(), closed = vi.fn();
    options.isCancelled = () => mode === 'cancel' && stop.signal.aborted;
    options.assertLeaseHealthy = () => {
      if (mode === 'lease loss' && stop.signal.aborted) throw new Error('lease expired');
    };

    let attempts = 0, target = '', original: Buffer | undefined, replacement: Buffer | undefined;
    const matches = (line: string, verb: string) => attachment
      ? line === verb + ' ' + name
      : line.startsWith(verb + ' ') && /^[a-f0-9-]{36}\.json\.tmp-/.test(line.slice(verb.length + 1));
    const ftp = await spawnFakeFtp({
      files: { ...(attachment && retry ? {} : { [file]: bytes }), '/sync/data_governance/format.json': '{"format_version":4,"min_client":4}' },
      intercept(line, server) {
        if (attachment ? line === 'RNTO ' + name : /^RNTO .*\.json$/.test(line)) {
          if (++attempts === 1 && retry) return { code: 451, text: 'Try later' };
        }
        if (matches(line, 'SIZE') && (!retry || attempts === (attachment ? 2 : 1))) {
          target = attachment ? file : prefix + line.slice(5);
          original = server.files.get(target)!;
          if (mode === 'replaced' || retry) {
            replacement = attachment ? Buffer.from(bytes)
              : Buffer.from(original.toString().replace('"size":10', '"size":11'));
            if (attachment) replacement[0] = replacement[0]! ^ 1;
            server.addFile(target, replacement);
          }
        }
        if (matches(line, 'RETR')) {
          if (mode === 'read refused') return { code: 451, text: 'Read failed' };
          if (mode === 'short read' || mode === 'long read') {
            replacement = mode === 'short read' ? original!.subarray(0, 3) : Buffer.concat([original!, original!]);
            server.addFile(target, replacement);
          }
        }
        return null;
      },
      stallData: line => matches(line, 'RETR') && (mode === 'cancel' || mode === 'lease loss')
        ? channel => {
          channel.on('close', closed);
          channel.resume();
          channel.write(original!.subarray(0, 1), () => stop.abort());
        } : undefined,
    });
    providerService.setCancelToken(stop.signal, options.assertLeaseHealthy);
    try {
      const storage = await providerService.createStorage({
        provider: 'ftp', root: 'sync', ftp: { host: ftp.host, port: ftp.port, username: 'user', password: 'pass', useTls: false },
      });
      const report = vi.fn();
      const run = syncVfsBlobs(storage, root, 'Upload', options, progress ? report : null);
      if (mode === 'lease loss') await expect(run).rejects.toThrow('lease expired');
      else if (!attachment && !success) await expect(run).rejects.toThrow(mode === 'cancel' ? '已取消' : '暂存对象');
      else expect(await run).toEqual({
        uploaded: success ? 1 : 0, downloaded: 0, upload_failures: success ? [] : [hash], download_failures: [],
      });
      if (mode === 'cancel' || mode === 'lease loss') await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
      const { commands, files, errors } = ftp.server;
      expect(errors).toEqual([]);
      expect(readFileSync(path)).toEqual(bytes);
      if (attachment) expect(original).toEqual(bytes);
      else expect(JSON.parse(original!.toString()).entries[hash].size).toBe(bytes.length);
      if (mode === 'replaced' || retry) {
        expect(replacement).toHaveLength(original!.length);
        expect(replacement).not.toEqual(original);
      }
      if (!success) expect(files.get(target)).toEqual(replacement ?? original);
      if (!attachment) expect(files.get(file)).toEqual(bytes);
      const count = (verb: string, object: RegExp) => commands.filter(line => line.startsWith(verb + ' ') && object.test(line)).length;
      const uploads = retry && attachment ? 2 : 1;
      expect(report.mock.calls.map(([, done]) => done)).toEqual(progress ? Array(uploads).fill([0, bytes.length]).flat() : []);
      expect(count('STOR', /\.bin\.tmp-/)).toBe(uploads);
      expect(count('RETR', /\.bin$/)).toBe(1);
      expect(count('RNTO', /\.bin$/)).toBe(uploads);
      const manifests = attachment && !success ? 0 : retry ? 2 : 1;
      expect(count('STOR', /\.json\.tmp-/)).toBe(manifests);
      expect(count('RETR', /\.json\.tmp-/)).toBe(manifests);
      expect(count('RNFR', /\.json\.tmp-/)).toBe(success || (!attachment && retry) ? 1 : 0);
      expect(count('RNTO', /\.json$/)).toBe(success || (!attachment && retry) ? 1 : 0);
      expect(commands.some(line => line.startsWith('DELE '))).toBe(false);
      expect([...files.keys()].filter(key => key.startsWith(prefix) && key.endsWith('.json'))).toHaveLength(success ? 1 : 0);
      if (!stop.signal.aborted) {
        const published = await downloadBlobsManifest(storage, options);
        expect(published.entries.get(hash)?.size).toBe(success ? BigInt(bytes.length) : undefined);
      }
    } finally {
      providerService.clearCancelToken();
      options.codec.dispose();
      await ftp.server.close();
    }
  });
}

for (const kind of ['attachment', 'manifest']) for (const progress of [false, true]) {
  it.each([
    'accepted', 'replaced before 204', 'saved', 'replaced', 'replaced on readback', 'initially hidden', 'initially hidden replacement',
    'unreadable', 'denied', 'hidden replacement', 'ignored condition', 'not saved', 'never saved', 'cancel', 'lease loss',
  ])('WebDAV file publication for ' + kind + ' (progress ' + progress + ') / %s', async mode => {
    const { options, root, bytes, hash, path, rel } = await transferFixture();
    mkdirSync(dirname(path));
    writeFileSync(path, bytes);
    const file = '/sync/data_governance/blobs/' + rel, prefix = '/sync/data_governance/file_manifests/blobs/';
    const files = new Map<string, Buffer>([['/sync/data_governance/format.json', Buffer.from('{"format_version":4,"min_client":4}')]]);
    const attachment = kind === 'attachment';
    const hidden = mode === 'hidden replacement' || mode === 'ignored condition';
    const absent = mode === 'not saved' || mode === 'never saved';
    const replaced = mode.startsWith('replaced') || mode === 'initially hidden replacement' || hidden;
    const accepted = mode === 'accepted' || mode === 'replaced before 204';
    const success = ['accepted', 'saved', 'initially hidden', 'not saved'].includes(mode);
    let manifest = '', reads = 0, stopped = false, nextRound = false;
    options.isCancelled = () => stopped && mode === 'cancel';
    options.assertLeaseHealthy = () => { if (stopped && mode === 'lease loss') throw new Error('lease expired'); };
    const events: string[] = [], probes: string[] = [], writes: Buffer[] = [];
    let other: Buffer | undefined;
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const key = new URL(String(input)).pathname, method = init!.method!;
      const condition = new Headers(init?.headers).get('if-none-match');
      const reply = (status: number) => new Response(null, { status, headers: { 'Retry-After': '0' } });
      if (method === 'MKCOL') return reply(201);
      if (method === 'PUT' && key.startsWith(prefix) && key.endsWith('.json')) manifest ||= key;
      const target = attachment ? file : manifest;
      const event = method + (condition ?? '');
      if (key.startsWith(target + '.tmp-')) probes.push(event);
      if (key === target && !nextRound) {
        events.push(event);
        if (method === 'GET') {
          ++reads;
          if (mode === 'cancel' || mode === 'lease loss') stopped = true;
          if (mode === 'denied') return reply(403);
          if (hidden || mode === 'unreadable' || (mode.startsWith('initially hidden') && reads === 1)) return reply(404);
          if (mode === 'replaced on readback' && reads === 2) files.set(key, other!);
        }
        if (method === 'PROPFIND' && hidden) return reply(404);
      }
      if (method === 'PROPFIND') {
        const object = key === prefix ? manifest : key, data = files.get(object);
        if (!data) return reply(404);
        return new Response('<d:multistatus xmlns:d="DAV:"><d:response><d:href>' + object + '</d:href><d:propstat>'
          + '<d:prop><d:getcontentlength>' + data.length + '</d:getcontentlength></d:prop>'
          + '<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>', { status: 207 });
      }
      if (method === 'GET' && files.has(key)) return new Response(Uint8Array.from(files.get(key)!));
      if (method !== 'PUT') return reply(404);
      const body = Buffer.from(await new Response(init?.body).arrayBuffer());
      if (key === target) writes.push(body);
      if (condition === '*' && files.has(key) && mode !== 'ignored condition') return reply(412);
      if (key === target && (writes.length === 1 || mode === 'never saved')) {
        other = attachment ? Buffer.from(body) : Buffer.from(body.toString().replace('"size":10', '"size":11'));
        if (attachment) other[0]! ^= 1;
        if (!absent) files.set(key, body);
        if (replaced && mode !== 'replaced on readback') files.set(key, other);
        return reply(accepted ? 204 : 502);
      }
      files.set(key, body);
      return reply(204);
    });
    try {
      const storage = await providerService.createStorage({
        root: 'sync', webdav: { endpoint: 'http://localhost/', username: 'test', password: 'test' },
      });
      const report = vi.fn();
      const run = syncVfsBlobs(storage, root, 'Upload', options, progress ? report : null);
      const finalConflict = mode === 'replaced before 204' || mode === 'replaced on readback';
      if (success || (attachment && (finalConflict || mode === 'cancel'))) {
        expect(await run).toEqual({
          uploaded: success ? 1 : 0, downloaded: 0, upload_failures: success ? [] : [hash], download_failures: [],
        });
      } else {
        const reason = mode === 'cancel' ? 'cancelled' : mode === 'lease loss' ? 'lease expired'
          : finalConflict ? 'E_SYNC_MANIFEST_CONFLICT' : replaced && !hidden ? '已更换' : 'E_SYNC_UPLOAD_UNCONFIRMED';
        await expect(run).rejects.toThrow(reason);
      }
      const verify = attachment ? ['PROPFIND', 'PROPFIND', 'GET'] : ['GET'];
      const retry = ['GET', 'PROPFIND', 'PUT*'];
      const expected = ['PUT'];
      if (!accepted) {
        if (absent || mode === 'hidden replacement') expected.push(...retry);
        else if (mode.startsWith('initially hidden') || mode === 'unreadable') expected.push('GET', 'PROPFIND', 'GET');
        else if (mode === 'ignored condition') expected.push('GET', 'PROPFIND');
        else expected.push('GET');
      }
      if (mode === 'never saved') expected.push(...retry);
      if (success || finalConflict) expected.push(...verify);
      expect(events).toEqual(expected);
      expect(probes).toEqual(mode === 'ignored condition' ? ['PUT*', 'PUT*'] : hidden || absent ? ['PUT*', 'PUT*', 'GET'] : []);
      for (const body of writes) expect(body).toEqual(writes[0]);
      expect(other).toHaveLength(writes[0]!.length);
      expect(other).not.toEqual(writes[0]);
      expect(files.get(attachment ? file : manifest)).toEqual(mode === 'never saved' ? undefined : replaced ? other : writes[0]);
      expect(request.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
      expect(readFileSync(path)).toEqual(bytes);
      if (progress && success) expect(report).toHaveBeenLastCalledWith('VFS blob ' + hash, bytes.length, bytes.length);
      const listed = (attachment ? success : mode !== 'never saved');
      expect([...files.keys()].filter(k => k.startsWith(prefix) && k.endsWith('.json'))).toHaveLength(listed ? 1 : 0);
      stopped = false;
      nextRound = true;
      const published = await downloadBlobsManifest(storage, options);
      expect(published.entries.get(hash)?.size).toBe(listed ? (!attachment && replaced ? 11n : 10n) : undefined);
    } finally { request.mockRestore(); options.codec.dispose(); }
  });
}

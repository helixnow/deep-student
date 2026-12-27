import syncProviders, { providerService } from '../../sync-providers/index.ts';
import { readFile } from 'node:fs/promises';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { createTestHost } from './host-fixture.ts';
import plugin from '../index.ts';
import { createPayloadCodec, type SyncService } from '../api.ts';
import type { CloudStorage } from '../../sync-providers/api.ts';
import { deviceIdShortHash } from '../../sync-providers/api.ts';
import { compression } from '../../../platform/native/compression/index.ts';
import { buildChangeKeyV3, buildChangeKeyV4, parseChangeKey, parseVersionFromKey, pathIdMatchesDevice } from '../src/change-keys.ts';
import { uploadShard } from '../src/upload-changes.ts';
import { uploadManifest } from '../src/manifest-upload.ts';
import { createManifest } from '../src/merge.ts';
import { deviceManifestKey, deviceManifestLegacyKey } from '../src/remote-manifest.ts';

let host: Awaited<ReturnType<typeof createTestHost>>;
let sync: SyncService;
const published = vi.fn();
const bindInstance = vi.fn();
const codec = await createPayloadCodec(undefined, null);
const options = { deviceId: 'device-1', codec };
beforeAll(async () => {
  host = await createTestHost({ plugins: [syncProviders, plugin], provide: { syncProvider: undefined, storage: {}, paths: {}, syncSupport: { state: {
    bindInstance, nextUploadSeq: () => 43n, markPublishedSeq: published,
  } } } });
  sync = host.ctx.sync;
});
afterAll(async () => { codec.dispose(); await host.dispose(); });

function cloud(v4: boolean, badSize = false) {
  const files = new Map<string, Uint8Array>([
    ['data_governance/format.json', Buffer.from(JSON.stringify({ format_version: 4, min_client: v4 ? 4 : 3,
      compatibility_lease: { expires_at: '2999-01-01T00:00:00Z' } }))],
    ['data_governance/instance.json', Buffer.from('{"instance_id":"instance"}')],
  ]);
  const put = vi.fn(async (key: string, bytes: Uint8Array) => { files.set(key, bytes); });
  const storage = {
    providerName: () => 'memory', instanceBindingHint: () => 'root', put,
    get: async (key: string) => files.get(key) ?? null,
    listOutcome: async (prefix: string) => ({ files: [...files.keys()].filter(key => key.startsWith(prefix)).map(key => ({ key })), truncated: false }),
    stat: async (key: string) => files.has(key) ? { key, size: files.get(key)!.length + (badSize ? 1 : 0) } : null,
    putFile: vi.fn(async (key: string, path: string, progress?: (done: number, total: number) => void) => {
      const bytes = await readFile(path); files.set(key, bytes); progress?.(bytes.length, bytes.length); return '';
    }),
  };
  return { files, put, storage: storage as unknown as CloudStorage, stream: storage.putFile };
}
const changes = [{ table_name: 'notes', record_id: 'n1', operation: 'Update' as const,
  data: { id: 'n1', content: 'body' }, changed_at: '2026-01-01T00:00:00Z' }];

it('record_path_id_is_short_hash_and_matches_raw_or_hashed', () => {
  const raw = 'device-1', hashed = deviceIdShortHash(raw);
  expect(hashed).toHaveLength(16); expect(hashed).not.toBe(raw); expect(hashed).toMatch(/^[0-9a-fA-F]+$/u);
  expect(pathIdMatchesDevice(raw, raw)).toBe(true);
  expect(pathIdMatchesDevice(hashed, raw)).toBe(true);
  expect(pathIdMatchesDevice('device-other', raw)).toBe(false);
  expect(deviceManifestKey(raw)).toBe(`data_governance/manifests/${hashed}.json`);
  expect(deviceManifestLegacyKey(raw)).toBe('data_governance/manifests/device-1.json');
});

it('regression_c1_v3_change_key_parses_seq_and_timestamp', () => {
  const key = buildChangeKeyV3('device-1', 42n, 1707500000n);
  expect(parseVersionFromKey(key)).toBe(1707500000n);
  expect(key).not.toContain('device-1');
  expect(parseChangeKey(key)).toEqual({ kind: 'v3', deviceId: deviceIdShortHash('device-1'), seq: 42n, version: 1707500000n });
});

it('v4_change_shard_key_is_sequenced_and_parseable', () => {
  const key = buildChangeKeyV4('device-1', 43n, 1707500001n);
  expect(key.startsWith(`data_governance/v4/shards/${deviceIdShortHash('device-1')}/`)).toBe(true);
  expect(key).not.toContain('device-1');
  expect(parseChangeKey(key)).toEqual({ kind: 'v4Shard', deviceId: deviceIdShortHash('device-1'), seq: 43n,
    version: 1707500001n, operationId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
});

it.each([false, true])('uploads compressed changes and advances published seq only after verification: v4=%s', async v4 => {
  const remote = cloud(v4); published.mockClear();
  await sync.uploadEnrichedChanges(remote.storage, changes, options);
  const key = remote.put.mock.calls[0]![0];
  const parsed = parseChangeKey(key)!;
  expect(parsed.kind).toBe(v4 ? 'v4Shard' : 'v3');
  const payload = JSON.parse(Buffer.from(await compression.zstdDecode(remote.files.get(key)!)).toString());
  expect(payload.changes[0].data).toEqual(changes[0]!.data);
  expect(payload.source_seq).toBe(43);
  if (parsed.kind === 'v4Shard') expect(payload.operation_id).toBe(parsed.operationId);
  expect(published).toHaveBeenCalledExactlyOnceWith('instance', 'device-1', 43n);
});

it('regression_c8_upload_path_verifies_size', async () => {
  const remote = cloud(true, true); published.mockClear();
  await expect(sync.uploadEnrichedChanges(remote.storage, changes, options)).rejects.toThrow('上传后 size 校验失败');
  expect(remote.put).toHaveBeenCalledTimes(1);
  expect(published).not.toHaveBeenCalled();
});

it('regression_c8_upload_path_verifies_size: same-length wrong bytes cannot advance published sequence', async () => {
  const remote = cloud(true); published.mockClear();
  const get = remote.storage.get.bind(remote.storage);
  remote.storage.get = async key => {
    const bytes = await get(key);
    if (bytes !== null && key.endsWith('.json.zst')) { const wrong = Uint8Array.from(bytes); wrong[0]! ^= 255; return wrong; }
    return bytes;
  };
  await expect(sync.uploadEnrichedChanges(remote.storage, changes, options)).rejects.toThrow('记录级变更 上传后回读不一致');
  expect(remote.put).toHaveBeenCalledTimes(1); expect(published).not.toHaveBeenCalled();
});

it('streams upload progress with a temporary file and removes it afterward', async () => {
  const remote = cloud(true); const progress = vi.fn();
  await sync.uploadEnrichedChanges(remote.storage, changes, options, progress);
  expect(remote.stream).toHaveBeenCalledTimes(1);
  expect(progress).toHaveBeenCalled();
  expect(remote.put).not.toHaveBeenCalled();
  const path = remote.stream.mock.calls[0]![1];
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each(['stream', 'stat', 'readback'])('stops a permanent %s failure before falling back to another PUT', async step => {
  const remote = cloud(true);
  published.mockClear();
  const blocked = new Error('HTTP 403 forbidden');
  if (step === 'stream') remote.stream.mockRejectedValueOnce(blocked);
  if (step === 'stat') {
    const stat = remote.storage.stat.bind(remote.storage);
    remote.storage.stat = async key => {
      if (remote.stream.mock.calls.length) throw blocked;
      return stat(key);
    };
  }
  if (step === 'readback') {
    const get = remote.storage.get.bind(remote.storage);
    remote.storage.get = async key => {
      if (remote.stream.mock.calls.length) throw blocked;
      return get(key);
    };
  }
  await expect(sync.uploadEnrichedChanges(remote.storage, changes, options, vi.fn())).rejects.toThrow('HTTP 403');
  expect(remote.stream).toHaveBeenCalledTimes(1);
  expect(remote.put).not.toHaveBeenCalled();
  expect(published).not.toHaveBeenCalled();
  await expect(readFile(remote.stream.mock.calls[0]![1])).rejects.toMatchObject({ code: 'ENOENT' });
});

it('checks the lease after a streaming failure before sending the fallback', async () => {
  const remote = cloud(true);
  published.mockClear();
  remote.stream.mockRejectedValueOnce(new Error('connection reset'));
  const guarded = { ...options, assertLeaseHealthy() {
    if (remote.stream.mock.calls.length) throw new Error('lease lost');
  } };
  await expect(sync.uploadEnrichedChanges(remote.storage, changes, guarded, vi.fn())).rejects.toThrow('lease lost');
  expect(remote.stream).toHaveBeenCalledTimes(1);
  expect(remote.put).not.toHaveBeenCalled();
  expect(published).not.toHaveBeenCalled();
});

it('falls back once after an interrupted stream and verifies the same change', async () => {
  const remote = cloud(true);
  published.mockClear();
  remote.stream.mockRejectedValueOnce(new Error('connection reset'));
  await sync.uploadEnrichedChanges(remote.storage, changes, options, vi.fn());
  expect(remote.stream).toHaveBeenCalledTimes(1);
  expect(remote.put).toHaveBeenCalledTimes(1);
  expect(remote.put.mock.calls[0]![0]).toBe(remote.stream.mock.calls[0]![0]);
  expect(published).toHaveBeenCalledExactlyOnceWith('instance', 'device-1', 43n);
});

it.each(['[E_VERIFIED_PUBLISH_UNCONFIRMED]', 'FTP RNTO 结果未确认'])('does not replay an uncertain write marked %s', async message => {
  for (const streaming of [true, false]) {
    const remote = cloud(true);
    published.mockClear();
    const failure = new Error(message);
    if (streaming) remote.stream.mockRejectedValueOnce(failure);
    else remote.put.mockRejectedValueOnce(failure);
    await expect(sync.uploadEnrichedChanges(remote.storage, changes, options, streaming ? vi.fn() : null)).rejects.toThrow(message);
    expect(remote.stream).toHaveBeenCalledTimes(streaming ? 1 : 0);
    expect(remote.put).toHaveBeenCalledTimes(streaming ? 0 : 1);
    expect(published).not.toHaveBeenCalled();
  }
});

it.each(['failure', 'readback'])('stops a replaced sync after a late shard %s', async stage => {
  const remote = cloud(true);
  published.mockClear();
  const original = new AbortController();
  const replace = () => { original.abort(); providerService.setCancelToken(new AbortController().signal); };
  const get = remote.storage.get.bind(remote.storage);
  if (stage === 'failure') remote.stream.mockImplementationOnce(async () => { replace(); throw new Error('reset'); });
  else remote.storage.get = async key => {
    const bytes = await get(key);
    if (remote.stream.mock.calls.length) replace();
    return bytes;
  };
  providerService.setCancelToken(original.signal);
  try {
    await expect(sync.uploadEnrichedChanges(remote.storage, changes, options, vi.fn())).rejects.toThrow('已取消');
    expect(remote.stream).toHaveBeenCalledTimes(1);
    expect(remote.put).not.toHaveBeenCalled();
    expect(published).not.toHaveBeenCalled();
    await expect(readFile(remote.stream.mock.calls[0]![1])).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { providerService.clearCancelToken(); }
});

it.each([false, true])('preserves a replacement seen only on the first shard readback (streaming=%s)', async streaming => {
  const remote = cloud(true);
  published.mockClear();
  const get = remote.storage.get.bind(remote.storage);
  let replacement: Uint8Array | undefined;
  remote.storage.get = async key => {
    if (key.endsWith('.json.zst') && !replacement) {
      replacement = Uint8Array.from(remote.files.get(key)!);
      replacement[0]! ^= 1;
      remote.files.set(key, replacement);
    }
    return get(key);
  };
  await expect(sync.uploadEnrichedChanges(remote.storage, changes, options, streaming ? vi.fn() : null))
    .rejects.toThrow('上传后回读不一致');
  expect(remote.put.mock.calls.length + remote.stream.mock.calls.length).toBe(1);
  expect(replacement).toBeDefined();
  expect([...remote.files.values()]).toContain(replacement);
  expect(published).not.toHaveBeenCalled();
});

it('retries an interrupted readback without writing the shard again', async () => {
  const remote = cloud(true);
  published.mockClear();
  const get = remote.storage.get.bind(remote.storage);
  let reads = 0;
  remote.storage.get = async key => {
    if (key.endsWith('.json.zst') && ++reads === 1) throw new Error('connection reset');
    return get(key);
  };
  await sync.uploadEnrichedChanges(remote.storage, changes, options, vi.fn());
  expect(reads).toBe(2);
  expect(remote.stream).toHaveBeenCalledTimes(1);
  expect(remote.put).not.toHaveBeenCalled();
  expect(published).toHaveBeenCalledExactlyOnceWith('instance', 'device-1', 43n);
});

it('stops listing aliases when the original sync loses its slot', async () => {
  const remote = cloud(true);
  published.mockClear();
  const original = new AbortController();
  const list = vi.fn(async () => {
    original.abort();
    providerService.setCancelToken(new AbortController().signal);
    return { files: [], truncated: false };
  });
  remote.storage.listOutcome = list;
  providerService.setCancelToken(original.signal);
  try {
    await expect(sync.uploadEnrichedChanges(remote.storage, changes, options)).rejects.toThrow('已取消');
    expect(list).toHaveBeenCalledTimes(1);
    expect(remote.put).not.toHaveBeenCalled();
    expect(published).not.toHaveBeenCalled();
  } finally { providerService.clearCancelToken(); }
});

it.each([false, true])('proves shard creation rejects overwrites before uploading (progress=%s)', async streaming => {
  const { storage, put, stream } = cloud(true);
  published.mockClear();
  storage.providerName = () => 'S3';
  storage.putFileIfAbsent = stream;
  storage.putIfAbsent = async (key, bytes) => { await put(key, bytes); return true; };
  await expect(sync.uploadEnrichedChanges(storage, changes, options, streaming ? vi.fn() : null))
    .rejects.toThrow('仅在变更分片不存在时写入');
  expect(stream).not.toHaveBeenCalled();
  expect(put).toHaveBeenCalledTimes(2);
  expect(put.mock.calls[0]![0]).toContain('.tmp-');
  expect(put.mock.calls[1]![0]).toBe(put.mock.calls[0]![0]);
  expect(published).not.toHaveBeenCalled();
});

function davSize(key: string, size: number) {
  return new Response('<d:multistatus xmlns:d="DAV:"><d:response><d:href>' + key + '</d:href>'
    + '<d:propstat><d:prop><d:getcontentlength>' + size + '</d:getcontentlength></d:prop>'
    + '<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>', { status: 207 });
}

describe.each(['streamed shard', 'buffered shard', 'format', 'format upgrade', 'instance'])(
  'WebDAV publication after a 502 (%s)', target => {
    it.each(['saved', 'replaced', 'changed on readback', 'not saved', 'never saved', 'unreadable',
      ...(target === 'format upgrade' ? ['hidden update'] : [])])('%s', async mode => {
      const format = '/sync/data_governance/format.json';
      const instance = '/sync/data_governance/instance.json';
      const isFormat = target.startsWith('format');
      const streaming = target === 'streamed shard';
      const files = new Map<string, Buffer>([
        [format, Buffer.from('{"format_version":4,"min_client":4}')],
        [instance, Buffer.from('{"instance_id":"instance"}')],
      ]);
      if (target === 'format') files.delete(format);
      if (target === 'format upgrade') files.set(format, Buffer.from('{"format_version":3}'));
      if (target === 'instance') files.delete(instance);
      let path = isFormat ? format : target === 'instance' ? instance : '';
      const original = files.get(path);
      const writes: Buffer[] = [];
      const events: string[] = [];
      const conditions: (string | null)[] = [];
      const probes: (string | null)[] = [];
      const progress = vi.fn();
      let peer: Buffer | undefined;
      published.mockClear();
      bindInstance.mockClear();
      const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const key = new URL(String(input)).pathname;
        if (init?.method === 'MKCOL') return new Response(null, { status: 201 });
        if (init?.method === 'PROPFIND' && files.has(key)) {
          return davSize(key, files.get(key)!.length);
        }
        if (init?.method === 'GET' && key === path && writes.length) {
          events.push('GET');
          if (mode === 'hidden update') return new Response(null, { status: 404 });
          if (mode === 'unreadable') return new Response(null, { status: 403 });
          if (mode === 'changed on readback' && events.length === 3) files.set(key, peer!);
        }
        if (init?.method === 'GET' && files.has(key)) return new Response(Uint8Array.from(files.get(key)!));
        if (init?.method !== 'PUT') return new Response(null, { status: 404 });
        if (!path && key.endsWith('.json.zst')) path = key;
        const body = Buffer.from(await new Response(init.body).arrayBuffer());
        const condition = new Headers(init.headers).get('if-none-match');
        if (key.startsWith(path + '.tmp-')) probes.push(condition);
        if (key === path) {
          conditions.push(condition);
          writes.push(body);
          events.push('PUT');
          if (writes.length === 1 || mode === 'never saved') {
            if (isFormat && mode === 'changed on readback') peer = Buffer.from('{"format_version":3}');
            else if (isFormat || target === 'instance') peer = Buffer.from(body.toString() + ' ');
            else { peer = Buffer.from(body); peer[0]! ^= 1; }
            if (mode === 'replaced' || mode === 'hidden update') files.set(key, peer);
            else if (mode !== 'not saved' && mode !== 'never saved') files.set(key, body);
            return new Response(null, { status: 502, headers: { 'Retry-After': '0' } });
          }
        }
        if (condition === '*' && files.has(key)) return new Response(null, { status: 412 });
        files.set(key, body);
        return new Response(null, { status: 204 });
      });
      try {
        const storage = await providerService.createStorage({
          root: 'sync', webdav: { endpoint: 'http://localhost/', username: 'test', password: 'test' },
        });
        const run = isFormat ? sync.validateRemoteFormat(storage, true, options)
          : sync.uploadEnrichedChanges(storage, changes, options, streaming ? progress : null);
        if (mode === 'saved' || mode === 'not saved') {
          await run;
          expect(events).toEqual(mode === 'saved' ? ['PUT', 'GET', 'GET'] : ['PUT', 'GET', 'PUT', 'GET']);
          expect(files.get(path)).toEqual(writes[0]);
          if (streaming) expect(progress).toHaveBeenLastCalledWith(writes[0]!.length, writes[0]!.length);
          if (!isFormat) {
            const id = JSON.parse(files.get(instance)!.toString()).instance_id;
            expect(bindInstance).toHaveBeenCalledExactlyOnceWith(id, 'WebDAV', storage.instanceBindingHint());
            expect(published).toHaveBeenCalledExactlyOnceWith(id, options.deviceId, 43n);
          }
        } else {
          await expect(run).rejects.toThrow(mode === 'never saved' ? '502' : mode === 'unreadable' ? '403' : /不一致|已更换/);
          expect(published).not.toHaveBeenCalled();
          if (target === 'instance') expect(bindInstance).not.toHaveBeenCalled();
          if (mode === 'never saved') {
            expect(events).toEqual(['PUT', 'GET', 'PUT', 'GET', 'PUT']);
            expect(files.get(path)).toEqual(original);
          } else {
            expect(events).toEqual(mode === 'changed on readback' ? ['PUT', 'GET', 'GET'] : ['PUT', 'GET']);
            expect(files.get(path)).toEqual(mode === 'unreadable' ? writes[0] : peer);
          }
        }
        const retry = target !== 'format upgrade' && writes.length > 1;
        expect(probes).toEqual(retry ? ['*', '*'] : []);
        expect(conditions).toEqual(writes.map((_, index) => retry && index > 0 ? '*' : null));
        for (const body of writes) expect(body).toEqual(writes[0]);
      } finally { request.mockRestore(); }
    });
  },
);

function replacement(kind: string, sent: Buffer) {
  if (kind === 'shard') {
    const other = Buffer.from(sent);
    other[0]! ^= 1;
    return other;
  }
  const other = JSON.parse(sent.toString());
  if (kind === 'format') {
    other.min_client = 4;
    other.checkpoint.generation = 1;
  } else if (kind === 'instance') other.instance_id = globalThis.crypto.randomUUID();
  else {
    other.sync_transaction_id = globalThis.crypto.randomUUID();
    other.published_max_seq = 9;
  }
  return Buffer.from(JSON.stringify(other, null, 2));
}

const publications = ['shard', 'format', 'instance', 'manifest'].flatMap(kind =>
  [false, true].map(streaming => [kind, streaming] as [string, boolean]));

describe.each(publications)('WebDAV %s visibility after a lost reply (progress=%s)', (kind, streaming) => {
  it.each([
    'saved', 'replaced', 'still unreadable', 'hidden original', 'hidden replacement', 'concurrent create',
    'not saved', 'never saved', 'ignored condition', 'missing probe', 'denied probe', 'cancelled probe', 'lease lost',
  ])('%s', async mode => {
    const format = '/sync/data_governance/format.json';
    const instance = '/sync/data_governance/instance.json';
    const manifest = '/sync/' + deviceManifestKey(options.deviceId);
    const alias = '/sync/' + deviceManifestLegacyKey(options.deviceId);
    const files = new Map<string, Buffer>([
      [format, Buffer.from('{"format_version":4,"min_client":4}')],
      [instance, Buffer.from('{"instance_id":"instance"}')],
    ]);
    let path = kind === 'format' ? format : kind === 'instance' ? instance : kind === 'manifest' ? manifest : '';
    files.delete(path);
    const hidden = mode.startsWith('hidden');
    const saved = mode === 'saved' || mode === 'still unreadable' || mode === 'hidden original';
    const replaced = mode === 'replaced' || mode === 'hidden replacement' || mode === 'ignored condition';
    const controller = new AbortController();
    const progress = vi.fn();
    const target: string[] = [];
    const probe: string[] = [];
    const aliasReads: string[] = [];
    const writes: Buffer[] = [];
    let marker = '';
    let peer: Buffer | undefined;
    let stored = 0, deletes = 0, shardPuts = 0;
    published.mockClear();
    bindInstance.mockClear();
    providerService.setCancelToken(controller.signal);
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const key = new URL(String(input)).pathname;
      const method = init!.method!;
      const reply = (status: number) => new Response(null, { status, headers: { 'Retry-After': '0' } });
      if (method === 'MKCOL') return reply(201);
      if (method === 'DELETE') deletes++;
      const condition = new Headers(init?.headers).get('if-none-match');
      const event = method + (condition ? ' ' + condition : '');
      if (key.endsWith('.json.zst') && method === 'PUT') {
        shardPuts++;
        if (kind === 'shard') path ||= key;
      }
      if (key === alias && writes.length) aliasReads.push(event);
      if (key === path && (method === 'PUT' || writes.length)) {
        target.push(event);
        if (method === 'GET' && (target.length === 2 || mode === 'still unreadable' || hidden)) return reply(404);
        if (method === 'PROPFIND' && (hidden || mode === 'ignored condition')) return reply(404);
      } else if (key.startsWith(path + '.tmp-')) {
        marker ||= key;
        probe.push(key === marker ? event : 'unexpected key');
        if (mode === 'cancelled probe') controller.abort();
        if (mode === 'denied probe') return reply(403);
        if (method === 'GET' && mode === 'missing probe') return reply(404);
      }
      if (method === 'PROPFIND' && files.has(key)) return davSize(key, files.get(key)!.length);
      if (method === 'GET' && files.has(key)) return new Response(Uint8Array.from(files.get(key)!));
      if (method !== 'PUT') return reply(404);
      const body = Buffer.from(await new Response(init?.body).arrayBuffer());
      if (key === path) {
        writes.push(body);
        if (writes.length === 1) {
          peer = replacement(kind, body);
          if (saved || replaced) { files.set(key, body); stored++; }
          if (replaced) files.set(key, peer);
          return reply(502);
        }
        if (mode === 'never saved') return reply(502);
        if (mode === 'concurrent create') files.set(key, peer!);
      }
      if (condition === '*' && files.has(key) && mode !== 'ignored condition') return reply(412);
      files.set(key, body);
      if (key === path) stored++;
      return reply(201);
    });
    try {
      const storage = await providerService.createStorage({
        root: 'sync', webdav: { endpoint: 'http://localhost/', username: 'test', password: 'test' },
      });
      const seq = kind === 'manifest' ? 7n : 43n;
      const verified = vi.fn(), intent = vi.fn();
      const receipts = { scope: 'device', saved: [], verified, amend: vi.fn(), finish: vi.fn(), finishDeletedResource: vi.fn() };
      const state = { ...host.ctx.syncSupport.state, bindInstance, markPublishedSeq: published, nextUploadSeq: () => seq,
        publishedMaxSeq: () => published.mock.calls.length ? seq : 0n, cursors: () => new Map(),
        deviceRotationsForNew: () => [], markLegacyProcessed: intent, isLegacyProcessed: () => true };
      const guarded = { ...options, assertLeaseHealthy() {
        if (mode === 'lease lost' && probe.length) throw new Error('lease lost');
      } };
      const run = async () => {
        const recovery = { receipts, insertFloors: new Map(), reviewUpdatedAt: new Map() };
        await uploadShard(storage, [{ ...changes[0]!, change_log_id: 1 }], { ...guarded, recovery },
          () => state, host.ctx.nativeCompression, streaming ? progress : null);
        if (kind === 'manifest') await uploadManifest(storage, createManifest(options.deviceId, {}), guarded, () => state);
      };
      const collided = hidden || mode === 'concurrent create';
      const success = mode === 'saved' || mode === 'not saved';
      if (success) await run();
      else {
        const reason = mode === 'replaced' ? /已更换/ : mode === 'cancelled probe' ? /已取消/ : mode === 'lease lost' ? /lease lost/
          : mode === 'never saved' ? /请核对.*502/ : mode === 'denied probe' ? /请核对.*403/ : collided ? /请核对.*412/ : /E_SYNC_UPLOAD_UNCONFIRMED.*请核对/;
        await expect(run()).rejects.toThrow(reason);
      }
      const visible = ['saved', 'replaced', 'still unreadable'].includes(mode);
      const expected = ['PUT', 'GET', 'PROPFIND'];
      if (visible) expected.push('GET');
      if (collided || mode === 'not saved') expected.push('PUT *');
      if (mode === 'never saved') expected.push('PUT *', 'GET', 'PROPFIND', 'PUT *');
      if (success) {
        if (kind === 'shard') expected.push(...(streaming ? ['PROPFIND'] : []), 'PROPFIND');
        expected.push('GET');
        if (kind === 'format') expected.push('GET');
      }
      expect(target).toEqual(expected);
      expect(probe).toEqual(visible ? [] : ['denied probe', 'cancelled probe', 'lease lost'].includes(mode)
        ? ['PUT *'] : mode === 'ignored condition' ? ['PUT *', 'PUT *'] : ['PUT *', 'PUT *', 'GET']);
      expect(deletes).toBe(0);
      for (const body of writes) expect(body).toEqual(writes[0]);
      expect(stored).toBe(saved || replaced || mode === 'not saved' ? 1 : 0);
      expect(files.get(path)).toEqual(saved || mode === 'not saved' ? writes[0] : replaced || mode === 'concurrent create' ? peer : undefined);
      if (kind === 'manifest') {
        const retries = mode === 'never saved' ? 2 : 1;
        const conditional = expected.filter(event => event === 'PUT *').length;
        expect(aliasReads).toEqual(Array(retries + conditional + Number(success)).fill('GET'));
        if (files.has(path)) expect(JSON.parse(files.get(path)!.toString()).published_max_seq).toBe(saved || success ? 7 : 9);
      }
      const shardStarted = kind === 'manifest' || kind === 'shard' || success;
      const shardVerified = kind === 'manifest' || success;
      expect(shardPuts).toBe(kind === 'shard' ? writes.length : Number(shardStarted));
      expect(intent).toHaveBeenCalledTimes(Number(shardStarted));
      expect(verified).toHaveBeenCalledTimes(Number(shardVerified));
      expect(bindInstance).toHaveBeenCalledTimes(kind === 'manifest' ? 2 : Number(shardStarted));
      if (shardStarted) {
        const id = JSON.parse(files.get(instance)!.toString()).instance_id;
        expect(bindInstance).toHaveBeenCalledWith(id, 'WebDAV', storage.instanceBindingHint());
        if (shardVerified) expect(published).toHaveBeenCalledExactlyOnceWith(id, options.deviceId, seq);
      }
      if (!shardVerified) expect(published).not.toHaveBeenCalled();
      if (!streaming || !shardStarted) expect(progress).not.toHaveBeenCalled();
      if (streaming && shardVerified) {
        const size = [...files].find(([key]) => key.endsWith('.json.zst'))![1].length;
        expect(progress).toHaveBeenLastCalledWith(size, size);
      }
    } finally { request.mockRestore(); providerService.clearCancelToken(); }
  });
});

it.each([false, true])('keeps a WebDAV shard fallback create-only outside the transport loop (progress=%s)', async streaming => {
  const { storage, files, put, stream } = cloud(true);
  published.mockClear();
  storage.providerName = () => 'WebDAV';
  storage.getBounded = storage.get;
  const failure = new Error('connection reset');
  if (streaming) stream.mockRejectedValueOnce(failure);
  else put.mockRejectedValueOnce(failure);
  const peer = Buffer.from('concurrent change');
  const conditional = vi.fn(async (key: string, bytes: Uint8Array) => {
    if (key.endsWith('.json.zst')) files.set(key, peer);
    if (files.has(key)) return false;
    files.set(key, bytes);
    return true;
  });
  storage.putIfAbsent = conditional;
  await expect(sync.uploadEnrichedChanges(storage, changes, options, streaming ? vi.fn() : null))
    .rejects.toThrow(/E_SYNC_UPLOAD_UNCONFIRMED.*请核对/);
  const key = (streaming ? stream : put).mock.calls[0]![0];
  expect(stream).toHaveBeenCalledTimes(streaming ? 1 : 0);
  expect(put).toHaveBeenCalledTimes(streaming ? 0 : 1);
  const probe = conditional.mock.calls[0]![0];
  expect(probe.startsWith(key + '.tmp-')).toBe(true);
  expect(conditional.mock.calls.map(([path]) => path)).toEqual([probe, probe, key]);
  expect(files.get(key)).toBe(peer);
  expect(published).not.toHaveBeenCalled();
});

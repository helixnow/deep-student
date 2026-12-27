import { providerService } from '../../sync-providers/index.ts';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createTestHost } from './host-fixture.ts';
import plugin from '../index.ts';
import { createPayloadCodec, type SyncService } from '../api.ts';
import { createManifest } from '../src/merge.ts';
import { uploadManifest } from '../src/manifest-upload.ts';
import { retryOriginalShard } from '../src/upload-recovery.ts';
import { deviceManifestKey, MANIFESTS_PREFIX, parseSyncManifest } from '../src/remote-manifest.ts';
import type { CloudStorage } from '../../sync-providers/api.ts';
import { CLOUD_RATE_LIMITED_CODE } from '../../sync-providers/api.ts';

class Storage {
  files = new Map<string, Uint8Array>();
  puts: string[] = [];
  deletes: string[] = [];
  failPut?: Error;
  failDelete?: Error;
  get = async (key: string) => this.files.get(key) ?? null;
  put = async (key: string, bytes: Uint8Array) => {
    this.puts.push(key);
    if (this.failPut) throw this.failPut;
    this.files.set(key, bytes.slice());
  };
  listOutcome = async (prefix: string) => ({
    files: [...this.files].filter(([key]) => key.startsWith(prefix)).map(([key, bytes]) => ({ key, size: bytes.length, lastModified: '' })),
    truncated: false,
  });
  stat = async (key: string) => this.files.has(key) ? { key } : null;
  delete = async (key: string) => {
    this.deletes.push(key);
    if (this.failDelete) throw this.failDelete;
    this.files.delete(key);
  };
  providerName = () => 'memory';
  instanceBindingHint = () => 'root';
  seed(key: string, value: unknown) { this.files.set(key, Buffer.from(JSON.stringify(value))); }
  cloud() { return this as unknown as CloudStorage; }
}

class VersionedStorage extends Storage {
  supportsConditionalPut = () => true;
  getBounded = (key: string) => this.get(key);
  tag(key: string) {
    const bytes = this.files.get(key);
    return bytes && `"${Buffer.from(bytes).toString('hex')}"`;
  }
  async getWithEtag(key: string) {
    const bytes = this.files.get(key);
    return bytes ? { bytes, etag: this.tag(key) } : null;
  }
  async putIfAbsent(key: string, bytes: Uint8Array) {
    if (this.files.has(key)) return false;
    await this.put(key, bytes);
    return true;
  }
  async putIfMatch(key: string, bytes: Uint8Array, etag: string) {
    if (this.tag(key) !== etag) return false;
    await this.put(key, bytes);
    return true;
  }
  async deleteIfMatch(key: string, etag: string) {
    if (this.tag(key) !== etag) return false;
    await this.delete(key);
    return true;
  }
}

const codec = await createPayloadCodec(undefined, null);
const options = { deviceId: 'current', codec };
let host: Awaited<ReturnType<typeof createTestHost>>;
let service: SyncService;
const state = {
  bindInstance: vi.fn(), deviceRotationsForNew: () => [] as [string, string][],
  publishedMaxSeq: () => 9007199254740993n, cursors: () => new Map([['peer', 9007199254740995n]]),
};
beforeAll(async () => {
  host = await createTestHost({ plugins: [plugin], provide: {
    storage: {}, paths: {}, syncSupport: { state },
  } });
  service = host.ctx.sync;
});
afterAll(async () => { codec.dispose(); await host.dispose(); });

function manifest(device: string, schema: number, version = 1) {
  return createManifest(device, { vfs: { schema_version: schema, data_version: version, checksum: device } });
}

it('schema_upload_allows_upgrade_and_rejects_missing_local_database', async () => {
  const storage = new Storage();
  storage.seed(deviceManifestKey('peer'), manifest('peer', 20261006, 1000));
  await service.validateUploadSchemaCompatibility(storage.cloud(), manifest('writer', 20261023), options);
  const missing = service.validateUploadSchemaCompatibility(storage.cloud(), createManifest('writer', {}), options);
  await expect(missing).rejects.toThrow('local=0, cloud=20261006');
  await expect(missing).rejects.toThrow('[E_SYNC_SCHEMA_LOCAL_OLDER]');
  expect(storage.puts).toEqual([]);
});

it('schema_gate_checks_both_raw_and_hashed_manifests_before_deduplication', async () => {
  const storage = new Storage();
  storage.seed(deviceManifestKey('current'), manifest('current', 20261023));
  const downgraded = { ...manifest('current', 20261006, 999), published_max_seq: 999 };
  storage.seed(`${MANIFESTS_PREFIX}/current.json`, downgraded);
  await expect(service.validateUploadSchemaCompatibility(storage.cloud(), downgraded, options))
    .rejects.toThrow('local=20261006, cloud=20261023');
});

it.each(['current', 'peer'])('schema_upload_rejects_peer_and_same_device_downgrades_without_writes (manifest portion): %s', async device => {
  const storage = new Storage();
  const key = deviceManifestKey(device);
  storage.seed(key, manifest(device, 20261023));
  const original = storage.files.get(key)!.slice();
  const upload = service.uploadManifest(storage.cloud(), manifest('current', 20261006, 1000), options);
  await expect(upload).rejects.toThrow('vfs (local=20261006, cloud=20261023)');
  await expect(upload).rejects.toThrow('[E_SYNC_SCHEMA_LOCAL_OLDER]');
  expect(storage.files.size).toBe(1);
  expect(storage.files.get(key)).toEqual(original);
  expect(storage.puts).toEqual([]);
});

it('publishes verified bytes with exact state cursors, then removes legacy key', async () => {
  const storage = new VersionedStorage();
  storage.seed(`${MANIFESTS_PREFIX}/current.json`, manifest('current', 1));
  await service.uploadManifest(storage.cloud(), manifest('input-device', 1), options);
  const uploaded = parseSyncManifest(Buffer.from(storage.files.get(deviceManifestKey('current'))!).toString());
  expect(uploaded.device_id).toBe('current');
  expect(uploaded.format_version).toBe(4);
  expect(uploaded.published_max_seq).toBe(9007199254740993n);
  expect(uploaded.cursors.peer).toBe(9007199254740995n);
  expect(storage.files.has(`${MANIFESTS_PREFIX}/current.json`)).toBe(false);
  expect(state.bindInstance).toHaveBeenCalledWith(expect.any(String), 'memory', 'root');
  expect(storage.puts.filter(key => !key.includes('.tmp-'))).toEqual(['data_governance/format.json', 'data_governance/instance.json', deviceManifestKey('current')]);
});

it.each(['publishedMaxSeq', 'cursors'] as const)('keeps the last verified manifest on a %s read failure', async method => {
  const storage = new Storage();
  const key = deviceManifestKey('current');
  await service.uploadManifest(storage.cloud(), manifest('current', 1), options);
  const before = storage.files.get(key)!.slice();
  const read = vi.spyOn(state, method).mockImplementationOnce(() => { throw new Error('database busy'); });
  try {
    await expect(service.uploadManifest(storage.cloud(), manifest('current', 1, 2), options)).rejects.toThrow('database busy');
    expect(storage.files.get(key)).toEqual(before);
    expect(storage.puts.filter(path => path === key)).toHaveLength(1);
  } finally { read.mockRestore(); }
});

it('refuses to publish a download acknowledgement into a replaced instance', async () => {
  const storage = new Storage();
  storage.seed('data_governance/format.json', { format_version: 4, min_client: 4 });
  storage.seed('data_governance/instance.json', { instance_id: 'replacement' });
  await expect(uploadManifest(storage.cloud(), manifest('current', 1), options, () => host.ctx.syncSupport.state, 'original'))
    .rejects.toThrow('云端实例已更换或丢失');
  expect(storage.puts).toEqual([]);
});

it('sync_outer_retry_preserves_rate_limit_without_another_attempt', async () => {
  const storage = new Storage();
  storage.seed('data_governance/format.json', { format_version: 4, min_client: 4 });
  storage.seed('data_governance/instance.json', { instance_id: 'instance' });
  storage.failPut = new Error(`[${CLOUD_RATE_LIMITED_CODE}] HTTP 503 BlockedTemporarily`);
  await expect(service.uploadManifest(storage.cloud(), manifest('current', 1), options)).rejects.toThrow('BlockedTemporarily');
  expect(storage.puts).toHaveLength(1);
});

it('legacy deletion failure does not overturn verified publication', async () => {
  const storage = new VersionedStorage();
  storage.seed(`${MANIFESTS_PREFIX}/current.json`, manifest('current', 1));
  const remove = storage.delete;
  storage.delete = async key => {
    if (!key.includes('.tmp-')) storage.failDelete = new Error('permission denied');
    return remove(key);
  };
  await service.uploadManifest(storage.cloud(), manifest('current', 1), options);
  expect(storage.files.has(deviceManifestKey('current'))).toBe(true);
  expect(storage.deletes.filter(key => !key.includes('.tmp-'))).toEqual([`${MANIFESTS_PREFIX}/current.json`]);
  expect(storage.files.has(`${MANIFESTS_PREFIX}/current.json`)).toBe(true);
});

it.each(['instance', 'manifest'] as const)('regression_c8_upload_path_verifies_size: %s publication requires byte readback', async kind => {
  const storage = new Storage();
  storage.seed('data_governance/format.json', { format_version: 4, min_client: 4 });
  if (kind === 'manifest') storage.seed('data_governance/instance.json', { instance_id: 'existing' });
  const key = kind === 'instance' ? 'data_governance/instance.json' : deviceManifestKey('current');
  const get = storage.get;
  storage.get = async candidate => {
    const bytes = await get(candidate);
    if (bytes !== null && candidate === key && storage.puts.includes(candidate)) {
      const wrong = Uint8Array.from(bytes); wrong[0]! ^= 255; return wrong;
    }
    return bytes;
  };
  await expect(service.uploadManifest(storage.cloud(), manifest('current', 1), options)).rejects.toThrow('上传后回读不一致');
  expect(storage.puts).toContain(key);
});

it('rejects a conflicting remote manifest hidden from LIST and rechecks after a failed PUT', async () => {
  const storage = new Storage();
  storage.seed('data_governance/format.json', { format_version: 4, min_client: 4 });
  storage.seed('data_governance/instance.json', { instance_id: 'existing' });
  const key = deviceManifestKey('current');
  storage.files.set(
    key,
    Buffer.from(JSON.stringify({ ...manifest('current', 1), published_max_seq: 0 })
      .replace('"published_max_seq":0', '"published_max_seq":9007199254740994')),
  );
  storage.listOutcome = async () => ({ files: [], truncated: false });
  await expect(service.uploadManifest(storage.cloud(), manifest('current', 1), options))
    .rejects.toThrow('[E_SYNC_MANIFEST_CONFLICT]');
  expect(storage.puts).toEqual([]);

  // If PUT #1 fails and another writer supersedes the manifest before PUT #2,
  // the retry precheck must still abort before writing.
  storage.files.delete(key);
  const put = storage.put;
  let failedOnce = false;
  storage.put = async (target, bytes) => {
    if (target === key && !failedOnce) {
      failedOnce = true;
      storage.puts.push(target);
      storage.seed(key, { ...manifest('current', 1), superseded_by: 'other-device' });
      throw new Error('connection reset during write');
    }
    return put(target, bytes);
  };
  await expect(service.uploadManifest(storage.cloud(), manifest('current', 1), options))
    .rejects.toThrow(/connection reset during write.*E_SYNC_MANIFEST_CONFLICT/);
  expect(storage.puts.filter(path => path === key)).toHaveLength(1);
});

it('does not repeat a manifest PUT after its transport was aborted', async () => {
  const storage = new Storage();
  storage.seed('data_governance/format.json', { format_version: 4, min_client: 4 });
  storage.seed('data_governance/instance.json', { instance_id: 'instance' });
  storage.failPut = new DOMException('stopped', 'AbortError');
  await expect(service.uploadManifest(storage.cloud(), manifest('current', 1), options)).rejects.toThrow('stopped');
  expect(storage.puts).toHaveLength(1);
});

it.each(['precheck', 'PUT', 'readback', 'legacy readback'])('stops publication after losing the lease during %s', async step => {
  const storage = new Storage();
  const key = deviceManifestKey('current');
  const legacy = `${MANIFESTS_PREFIX}/current.json`;
  storage.seed(legacy, manifest('current', 1));
  storage.seed('data_governance/format.json', { format_version: 4, min_client: 4 });
  storage.seed('data_governance/instance.json', { instance_id: 'instance' });
  let lost = false;
  const afterLoss: string[] = [];
  const { get, put } = storage;
  storage.get = async path => {
    if (lost) afterLoss.push('GET');
    const bytes = await get(path);
    if (path === legacy && storage.puts.includes(key) && step === 'legacy readback') lost = true;
    if (path === key && step === (storage.puts.includes(key) ? 'readback' : 'precheck')) lost = true;
    return bytes;
  };
  storage.put = async (path, bytes) => {
    if (lost) afterLoss.push('PUT');
    await put(path, bytes);
    if (path === legacy && storage.puts.includes(key) && step === 'legacy readback') lost = true;
    if (path === key && step === 'PUT') lost = true;
  };
  const guarded = { ...options, assertLeaseHealthy() {
    if (lost) throw new Error('lease expired');
  } };
  await expect(service.uploadManifest(storage.cloud(), manifest('current', 1), guarded)).rejects.toThrow('lease expired');
  expect(afterLoss).toEqual([]);
  expect(storage.deletes).toEqual([]);
  expect(storage.files.has(legacy)).toBe(true);
  expect(storage.puts).toHaveLength(step === 'precheck' ? 0 : 1);
});

it('stops a replaced sync before reading back a late manifest PUT', async () => {
  const storage = new Storage();
  storage.seed('data_governance/format.json', { format_version: 4, min_client: 4 });
  storage.seed('data_governance/instance.json', { instance_id: 'instance' });
  const original = new AbortController();
  const { put, get } = storage;
  const late = vi.fn();
  storage.get = async key => {
    if (original.signal.aborted) late(key);
    return get(key);
  };
  storage.put = async (key, bytes) => {
    await put(key, bytes);
    original.abort();
    providerService.setCancelToken(new AbortController().signal);
  };
  providerService.setCancelToken(original.signal);
  try {
    await expect(service.uploadManifest(storage.cloud(), manifest('current', 1), options)).rejects.toThrow('已取消');
    expect(storage.puts).toHaveLength(1);
    expect(late).not.toHaveBeenCalled();
  } finally { providerService.clearCancelToken(); }
});

it.each(['primary', 'legacy', 'missing once'])('checks both aliases after a lost manifest readback (%s)', async mode => {
  const storage = new Storage();
  const key = deviceManifestKey('current');
  const legacy = MANIFESTS_PREFIX + '/current.json';
  storage.seed(legacy, manifest('current', 1));
  storage.seed('data_governance/format.json', { format_version: 4, min_client: 4 });
  storage.seed('data_governance/instance.json', { instance_id: 'instance' });
  const { get } = storage;
  let missed = false;
  const other = { ...manifest('current', 1), superseded_by: 'peer' };
  storage.get = async path => {
    if (path === key && storage.puts.includes(key) && !missed) {
      missed = true;
      if (mode !== 'missing once') storage.seed(mode === 'legacy' ? legacy : key, other);
      return null;
    }
    return get(path);
  };
  const result = service.uploadManifest(storage.cloud(), manifest('current', 1), options);
  if (mode === 'missing once') await result;
  else {
    await expect(result).rejects.toThrow('E_SYNC_MANIFEST_CONFLICT');
    expect(storage.files.get(mode === 'legacy' ? legacy : key)).toEqual(Buffer.from(JSON.stringify(other)));
  }
  expect(storage.puts).toEqual([key]);
});

it('stops reading other manifest aliases after the lease expires during decoding', async () => {
  const storage = new Storage();
  storage.seed(deviceManifestKey('peer'), manifest('peer', 1));
  storage.seed(deviceManifestKey('second'), manifest('second', 1));
  let lost = false;
  const get = vi.spyOn(storage, 'get');
  const guarded = { ...options, assertLeaseHealthy() { if (lost) throw new Error('lease expired'); },
    codec: { ...codec, async decode(bytes: Uint8Array) { lost = true; return codec.decode(bytes); } } };
  await expect(service.uploadManifest(storage.cloud(), manifest('current', 1), guarded)).rejects.toThrow('lease expired');
  expect(get).toHaveBeenCalledTimes(1);
  expect(storage.puts).toEqual([]);
});

it.each(['create', 'replace', 'delete'])('keeps a concurrent manifest at conditional %s', async step => {
  const storage = new VersionedStorage();
  const key = deviceManifestKey('current');
  const legacy = MANIFESTS_PREFIX + '/current.json';
  storage.seed('data_governance/format.json', { format_version: 4, min_client: 4 });
  storage.seed('data_governance/instance.json', { instance_id: 'instance' });
  storage.seed(legacy, manifest('current', 1));
  if (step !== 'create') storage.seed(key, manifest('current', 1));
  const target = step === 'delete' ? legacy : key;
  const peer = Buffer.from(JSON.stringify({ ...manifest('current', 1), published_max_seq: 9 }));
  const create = storage.putIfAbsent.bind(storage);
  const replace = storage.putIfMatch.bind(storage);
  const remove = storage.deleteIfMatch.bind(storage);
  storage.putIfAbsent = async (path, bytes) => {
    if (step === 'create' && path === target) storage.files.set(path, peer);
    return create(path, bytes);
  };
  storage.putIfMatch = async (path, bytes, etag) => {
    if (step === 'replace' && path === target) storage.files.set(path, peer);
    return replace(path, bytes, etag);
  };
  storage.deleteIfMatch = async (path, etag) => {
    if (step === 'delete' && path === target) storage.files.set(path, peer);
    return remove(path, etag);
  };
  const published = vi.spyOn(state, 'publishedMaxSeq').mockReturnValue(7n);
  try {
    await expect(service.uploadManifest(storage.cloud(), manifest('current', 1), options))
      .rejects.toThrow('E_SYNC_MANIFEST_CONFLICT');
    expect(storage.files.get(target)).toEqual(peer);
    expect(storage.puts.filter(path => path === key)).toHaveLength(step === 'delete' ? 1 : 0);
    expect(storage.deletes).not.toContain(legacy);
  } finally { published.mockRestore(); }
});

it('leaves the legacy alias on a backend without conditional deletion', async () => {
  const storage = new Storage();
  const legacy = MANIFESTS_PREFIX + '/current.json';
  storage.seed(legacy, manifest('current', 1));
  const original = storage.files.get(legacy);
  await service.uploadManifest(storage.cloud(), manifest('current', 1), options);
  expect(storage.files.get(legacy)).toEqual(original);
  expect(storage.deletes).toEqual([]);
});

it.each(['read', 'delete', 'cancel'])('preserves a recovery probe replaced at %s', async step => {
  const storage = new VersionedStorage();
  const original = new AbortController();
  const peer = Buffer.alloc(36, 7);
  const read = storage.getWithEtag.bind(storage);
  storage.getWithEtag = async key => {
    const item = await read(key);
    storage.files.set(key, peer);
    if (step === 'cancel') {
      original.abort();
      providerService.setCancelToken(new AbortController().signal);
    }
    return step === 'read' ? read(key) : item;
  };
  const beforePut = vi.fn();
  providerService.setCancelToken(original.signal);
  try {
    await expect(retryOriginalShard(storage.cloud(), 'instance', 'shard', Buffer.of(1), false, beforePut))
      .rejects.toThrow(step === 'cancel' ? '已取消' : 'E_SYNC_UPLOAD_UNCONFIRMED');
    expect([...storage.files.values()]).toEqual([peer]);
    expect(storage.deletes).toEqual([]);
    expect(beforePut).not.toHaveBeenCalled();
  } finally { providerService.clearCancelToken(); }
});

it.each([deviceManifestKey('current'), MANIFESTS_PREFIX + '/current.json'])(
  'rechecks schema on the revision authorizing replacement or removal of %s', async key => {
    const storage = new VersionedStorage();
    storage.seed('data_governance/format.json', { format_version: 4, min_client: 4 });
    storage.seed('data_governance/instance.json', { instance_id: 'instance' });
    const read = storage.getWithEtag.bind(storage);
    storage.getWithEtag = async path => {
      if (path === key) storage.seed(key, { ...manifest('current', 2), published_max_seq: 7 });
      return read(path);
    };
    const published = vi.spyOn(state, 'publishedMaxSeq').mockReturnValue(7n);
    try {
      await expect(service.uploadManifest(storage.cloud(), manifest('current', 1), options))
        .rejects.toThrow('E_SYNC_SCHEMA_LOCAL_OLDER');
      expect(storage.puts).toEqual([]);
      expect(storage.deletes).toEqual([]);
      expect(parseSyncManifest(Buffer.from(storage.files.get(key)!).toString()).databases.vfs!.schema_version).toBe(2);
    } finally { published.mockRestore(); }
  },
);

it('keeps a legacy alias when the store honors PUT conditions but ignores DELETE conditions', async () => {
  const storage = new VersionedStorage();
  const legacy = MANIFESTS_PREFIX + '/current.json';
  storage.seed(legacy, manifest('current', 1));
  const original = storage.files.get(legacy);
  storage.deleteIfMatch = async key => { await storage.delete(key); return true; };
  await service.uploadManifest(storage.cloud(), manifest('current', 1), options);
  expect(storage.files.has(deviceManifestKey('current'))).toBe(true);
  expect(storage.files.get(legacy)).toEqual(original);
  expect(storage.deletes).not.toContain(legacy);
});

it('does not adopt a same-sequence peer revision when retrying a rejected staged rename', async () => {
  const storage = new Storage();
  const key = deviceManifestKey('current');
  storage.seed(key, manifest('current', 1));
  const peer = Buffer.from(JSON.stringify(manifest('current', 1, 2)));
  const staged = vi.fn(async (_key: string, _data: Uint8Array, _limit: number, check: (bytes: Uint8Array | null) => Promise<void>) => {
    await check(await storage.get(key));
    storage.files.set(key, peer);
    throw new Error('451 temporary rename failure');
  });
  storage.cloud().putWithFinalCheck = staged;
  await expect(service.uploadManifest(storage.cloud(), manifest('current', 1), options))
    .rejects.toThrow('E_SYNC_MANIFEST_CONFLICT');
  expect(staged).toHaveBeenCalledTimes(1);
  expect(storage.files.get(key)).toEqual(peer);
  expect(storage.puts).not.toContain(key);
});

it('refuses to replay an FTP manifest without a final check on the staging session', async () => {
  const storage = new Storage();
  storage.providerName = () => 'FTP';
  storage.seed('data_governance/format.json', { format_version: 4, min_client: 4 });
  storage.seed('data_governance/instance.json', { instance_id: 'instance' });
  storage.failPut = new Error('451 busy');
  await expect(service.uploadManifest(storage.cloud(), manifest('current', 1), options))
    .rejects.toThrow('无法在改名前复核清单');
  expect(storage.puts).toEqual([deviceManifestKey('current')]);
});

it.each([
  'unchanged', 'same sequence', 'higher sequence', 'new alias', 'hidden update', 'new alias on creation',
  'saved update', 'saved creation', 'same outgoing sequence', 'saved with new alias', 'changed on readback',
])(
  'rechecks the original device manifest after a WebDAV 502 (%s)', async mode => {
    const path = '/sync/' + deviceManifestKey('current');
    const alias = '/sync/' + MANIFESTS_PREFIX + '/current.json';
    const original = { ...manifest('current', 1), published_max_seq: 3 };
    const peer = JSON.stringify({ ...original, published_max_seq: mode === 'higher sequence' ? 9 : 3,
      sync_transaction_id: 'peer' });
    const files = new Map([
      ['/sync/data_governance/format.json', '{"format_version":4,"min_reader_version":4}'],
      ['/sync/data_governance/instance.json', '{"instance_id":"fixture"}'],
      [path, JSON.stringify(original)],
    ]);
    if (mode === 'saved creation' || mode === 'new alias on creation') files.delete(path);
    if (mode === 'saved update') files.set(alias, JSON.stringify(original));
    let puts = 0, readsAfterPut = 0;
    const conditions: (string | null)[] = [];
    let sent = '';
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const key = new URL(String(input)).pathname;
      if (init?.method === 'MKCOL') return new Response(null, { status: 201 });
      if (init?.method === 'GET' && key === path && puts > 0) {
        readsAfterPut++;
        if (mode === 'hidden update') return new Response(null, { status: 404 });
        if (mode === 'changed on readback' && readsAfterPut === 2) files.set(key, peer);
      }
      if (init?.method === 'GET' && files.has(key)) return new Response(files.get(key));
      if (init?.method !== 'PUT' || key !== path) return new Response(null, { status: 404 });
      conditions.push(new Headers(init.headers).get('if-none-match'));
      const body = await new Response(init.body).text();
      if (++puts === 1) {
        sent = body;
        if (mode.startsWith('saved') || mode === 'changed on readback') files.set(path, sent);
        if (mode.startsWith('new alias') || mode === 'saved with new alias') files.set(alias, peer);
        if (mode === 'same sequence' || mode === 'higher sequence' || mode === 'hidden update') files.set(path, peer);
        if (mode === 'same outgoing sequence') files.set(path, sent + ' ');
        return new Response(null, { status: 502, headers: { 'Retry-After': '0' } });
      }
      files.set(key, body);
      return new Response(null, { status: 204 });
    });
    const published = vi.spyOn(state, 'publishedMaxSeq').mockReturnValue(7n);
    try {
      const storage = await providerService.createStorage({
        root: 'sync', webdav: { endpoint: 'http://localhost/', username: 'test', password: 'test' },
      });
      const run = service.uploadManifest(storage, manifest('current', 1), options);
      if (mode === 'unchanged' || mode === 'saved creation' || mode === 'saved update') {
        await run;
        expect(puts).toBe(mode === 'unchanged' ? 2 : 1);
        expect(readsAfterPut).toBe(2);
        expect(files.get(path)).toBe(sent);
        if (mode === 'saved update') expect(files.get(alias)).toBe(JSON.stringify(original));
        expect(Number(parseSyncManifest(files.get(path)!).published_max_seq)).toBe(7);
      } else {
        await expect(run).rejects.toThrow('E_SYNC_MANIFEST_CONFLICT');
        expect(puts).toBe(1);
        if (mode.startsWith('new alias') || mode === 'saved with new alias') {
          expect(files.get(alias)).toBe(peer);
          expect(files.get(path)).toBe(mode === 'new alias' ? JSON.stringify(original) : mode === 'new alias on creation' ? undefined : sent);
        } else {
          expect(files.get(path)).toBe(mode === 'same outgoing sequence' ? sent + ' ' : peer);
        }
      }
      expect(conditions).toEqual(Array(puts).fill(null));
    } finally { published.mockRestore(); request.mockRestore(); }
  },
);

it.each(['saved', 'missing', 'replaced', 'alias changed'])(
  'keeps a WebDAV manifest fallback tied to the first creation (%s)', async mode => {
    const remote = new Storage();
    const key = deviceManifestKey('current');
    const alias = MANIFESTS_PREFIX + '/current.json';
    const peer = Buffer.from(JSON.stringify({ ...manifest('current', 1), published_max_seq: 9 }));
    remote.providerName = () => 'WebDAV';
    remote.seed('data_governance/format.json', { format_version: 4, min_client: 4 });
    remote.seed('data_governance/instance.json', { instance_id: 'instance' });
    const storage = remote.cloud();
    let sent: Uint8Array | undefined;
    const initial = vi.fn(async (path: string, body: Uint8Array) => {
      sent = body;
      if (mode === 'saved') remote.files.set(path, body);
      throw new Error('connection reset');
    });
    storage.put = initial;
    const conditional = vi.fn(async (path: string, body: Uint8Array) => {
      if (mode === 'replaced' && path === key) remote.files.set(key, peer);
      if (remote.files.has(path)) return false;
      remote.files.set(path, body);
      return true;
    });
    storage.putIfAbsent = conditional;
    storage.getBounded = async path => {
      if (mode === 'alias changed') remote.files.set(alias, peer);
      return remote.get(path);
    };
    const published = vi.spyOn(state, 'publishedMaxSeq').mockReturnValue(7n);
    try {
      const result = service.uploadManifest(storage, manifest('current', 1), options);
      if (mode === 'alias changed') await expect(result).rejects.toThrow('E_SYNC_MANIFEST_CONFLICT');
      else if (mode === 'replaced') await expect(result).rejects.toThrow('E_SYNC_UPLOAD_UNCONFIRMED');
      else await result;
      expect(initial).toHaveBeenCalledTimes(1);
      expect(initial.mock.calls[0]![0]).toBe(key);
      const probe = conditional.mock.calls[0]?.[0];
      if (mode !== 'saved') expect(probe?.startsWith(key + '.tmp-')).toBe(true);
      expect(conditional.mock.calls.map(([path]) => path)).toEqual(mode === 'saved' ? []
        : mode === 'alias changed' ? [probe, probe] : [probe, probe, key]);
      expect(remote.files.get(key)).toEqual(mode === 'replaced' ? peer : mode === 'alias changed' ? undefined : sent);
      expect(remote.files.get(alias)).toEqual(mode === 'alias changed' ? peer : undefined);
      expect(remote.deletes).toEqual([]);
    } finally { published.mockRestore(); }
  },
);

it.each(['ignored', 'hidden', 'listed', 'saved', 'refused', 'cancelled', 'expired'])(
  'checks the old device publication before advertising the current device (%s)', async mode => {
    const remote = new Storage();
    remote.providerName = () => 'WebDAV';
    remote.seed('data_governance/format.json', { format_version: 4, min_client: 4 });
    remote.seed('data_governance/instance.json', { instance_id: 'instance' });
    const old = deviceManifestKey('previous');
    const current = deviceManifestKey('current');
    const peer = Buffer.from(JSON.stringify({ ...manifest('previous', 1), published_max_seq: 9 }));
    const storage = remote.cloud();
    const token = new AbortController();
    let expired = false;
    const attempts: string[] = [];
    const warn = vi.fn();
    const logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
    const rotations = vi.spyOn(state, 'deviceRotationsForNew').mockReturnValue([['previous', 'restore']]);
    const read = remote.get;
    storage.get = async key => key === old && mode !== 'saved' ? null : read(key);
    storage.getBounded = async key => read(key);
    storage.stat = async key => key === old && mode !== 'listed' ? null
      : { key, size: peer.byteLength, lastModified: '' };
    storage.putIfAbsent = async (key, body) => {
      if (remote.files.has(key) && mode !== 'ignored') return false;
      remote.files.set(key, body);
      return true;
    };
    storage.put = async (key, body, check) => {
      attempts.push(key);
      if (key !== old) { remote.files.set(key, body); return; }
      if (mode === 'refused') throw new Error('HTTP 403');
      remote.files.set(key, mode === 'saved' ? body : peer);
      if (mode === 'cancelled') token.abort();
      if (mode === 'expired') expired = true;
      const action = await check!();
      if (action === 'already-written') return;
      if (action === 'create-only' && !await storage.putIfAbsent(key, body)) throw new Error('HTTP 412');
      throw new Error('unexpected retry');
    };
    providerService.setCancelToken(token.signal);
    try {
      const run = uploadManifest(storage, manifest('current', 1), { ...options, logger,
        assertLeaseHealthy() { if (expired) throw new Error('lease expired'); },
      }, () => host.ctx.syncSupport.state);
      if (mode === 'saved' || mode === 'refused') {
        await run;
        expect(attempts).toEqual([old, current]);
        expect(remote.files.has(current)).toBe(true);
        if (mode === 'saved') expect(parseSyncManifest(Buffer.from(remote.files.get(old)!).toString()).superseded_by).toBe('current');
        else expect(remote.files.has(old)).toBe(false);
      } else {
        await expect(run).rejects.toThrow(mode === 'expired' ? 'lease expired' : mode === 'cancelled' ? '已取消' : 'E_SYNC_UPLOAD_UNCONFIRMED');
        expect(attempts).toEqual([old]);
        expect(remote.files.has(current)).toBe(false);
        expect(remote.files.get(old)).toEqual(peer);
      }
      expect(warn.mock.calls.filter(([text]) => text.includes('superseded_by'))).toHaveLength(mode === 'refused' ? 1 : 0);
    } finally { rotations.mockRestore(); providerService.clearCancelToken(); }
  },
);

it('only verifies a matching FTP device manifest after a refused rename', async () => {
  const storage = new Storage();
  storage.providerName = () => 'FTP';
  const key = deviceManifestKey('current');
  const stage = vi.fn(async (path: string, bytes: Uint8Array) => {
    storage.files.set(path, bytes);
    throw new Error('451 temporary rename failure');
  });
  storage.cloud().putWithFinalCheck = stage;
  await service.uploadManifest(storage.cloud(), manifest('current', 1), options);
  expect(stage).toHaveBeenCalledTimes(1);
  expect(storage.files.get(key)).toEqual(stage.mock.calls[0]![1]);
});

it.each(['original', 'saved', 'changed', 'removed', 'late change'])(
  'uses the original FTP format revision across a temporary refusal (%s)', async mode => {
    const { FORMAT_KEY, parseFormatDescriptor, writeFormatDescriptor } = await import('../src/remote-format.ts');
    const remote = new Storage();
    remote.providerName = () => 'FTP';
    const storage = remote.cloud();
    const original = Buffer.from('{"format_version":3}');
    const peer = Buffer.from('{"format_version":5}');
    remote.files.set(FORMAT_KEY, original);
    storage.getBounded = async key => remote.get(key);
    let attempts = 0;
    let sent: Uint8Array | undefined;
    storage.putWithFinalCheck = async (key, body, limit, check) => {
      attempts++;
      expect(key).toBe(FORMAT_KEY);
      expect(limit).toBeGreaterThanOrEqual(original.byteLength);
      if (attempts === 2 && mode === 'late change') remote.files.set(key, peer);
      await check(await remote.get(key));
      sent = body;
      if (attempts === 1) {
        if (mode === 'changed') remote.files.set(key, peer);
        if (mode === 'removed') remote.files.delete(key);
        if (mode === 'saved') remote.files.set(key, body);
        throw new Error('451 temporary rename failure');
      }
      remote.files.set(key, body);
    };
    const run = writeFormatDescriptor(storage, parseFormatDescriptor('{"format_version":4,"min_client":4}'), undefined, original);
    if (mode === 'original' || mode === 'saved') {
      await run;
      expect(remote.files.get(FORMAT_KEY)).toEqual(sent);
    } else {
      await expect(run).rejects.toThrow('E_SYNC_MANIFEST_CONFLICT');
      expect(remote.files.get(FORMAT_KEY)).toEqual(mode === 'removed' ? undefined : peer);
    }
    expect(attempts).toBe(mode === 'original' || mode === 'late change' ? 2 : 1);
    expect(remote.puts).toEqual([]);
  },
);

it.each(['missing', 'hidden', 'saved', 'conflict', 'unconditional', 'no cleanup', 'rate limit', 'cancel'])(
  'keeps S3 retry permission tied to the original object (%s)', async mode => {
    const { publicationRetry } = await import('../src/publication-retry.ts');
    const remote = new VersionedStorage();
    remote.providerName = () => 'S3';
    const key = 'index', data = Buffer.from('next');
    const peer = Buffer.from('user');
    if (mode === 'saved' || mode === 'hidden') remote.files.set(key, data);
    if (mode === 'conflict') remote.files.set(key, peer);
    let stopped = false;
    if (mode === 'no cleanup' || mode === 'cancel' || mode === 'rate limit') remote.deleteIfMatch = async () => {
      if (mode === 'rate limit') throw new Error('HTTP 429');
      stopped = mode === 'cancel';
      throw new Error('delete unavailable');
    };
    if (mode === 'unconditional') remote.putIfAbsent = async () => true;
    const active = () => { if (stopped) throw new Error('operation cancelled'); };
    const pending = publicationRetry(remote.cloud(), key, data, active);
    const attempt = pending.put(check => check(mode === 'hidden' ? null : undefined));
    if (mode === 'cancel') await expect(attempt).rejects.toThrow('operation cancelled');
    else if (mode === 'rate limit') await expect(attempt).rejects.toThrow('HTTP 429');
    else if (mode === 'conflict' || mode === 'unconditional') await expect(attempt).rejects.toThrow();
    else await expect(attempt).resolves.toBe(mode === 'saved' || mode === 'hidden' ? 'already-written' : 'create-only');
    expect(remote.puts).not.toContain(key);
    if (mode === 'no cleanup') expect(remote.files.size).toBe(1);
    if (mode === 'conflict') expect(remote.files.get(key)).toEqual(peer);
  },
);

it.each(['original', 'changed', 'removed', 'late change', 'unversioned', 'ignores condition', 'lost reply'])(
  'binds S3 format upgrades to the observed revision (%s)', async mode => {
    const { FORMAT_KEY, parseFormatDescriptor, writeFormatDescriptor } = await import('../src/remote-format.ts');
    const remote = new VersionedStorage();
    remote.providerName = () => 'S3';
    const original = Buffer.from('{"format_version":3}');
    const peer = Buffer.from('{"format_version":5}');
    if (mode !== 'removed') remote.files.set(FORMAT_KEY, mode === 'changed' ? peer : original);
    if (mode === 'unversioned') remote.tag = () => undefined;
    const conditional = remote.putIfMatch.bind(remote);
    const updates: string[] = [];
    remote.putIfMatch = async (key, data, tag) => {
      if (key !== FORMAT_KEY && mode === 'ignores condition') return true;
      if (key === FORMAT_KEY) {
        updates.push(tag);
        if (mode === 'late change') remote.files.set(key, peer);
      }
      const saved = await conditional(key, data, tag);
      if (key === FORMAT_KEY && mode === 'lost reply') throw new Error('reply lost');
      return saved;
    };
    const descriptor = parseFormatDescriptor('{"format_version":4,"min_client":4}');
    const result = writeFormatDescriptor(remote.cloud(), descriptor, undefined, original);
    if (mode === 'original' || mode === 'lost reply') {
      await result;
      expect(parseFormatDescriptor(Buffer.from(remote.files.get(FORMAT_KEY)!).toString())).toEqual(descriptor);
      expect(remote.puts.filter(key => key === FORMAT_KEY)).toHaveLength(1);
    } else {
      await expect(result).rejects.toThrow('E_SYNC_MANIFEST_CONFLICT');
      const expected = mode === 'removed' ? undefined : mode === 'late change' || mode === 'changed' ? peer : original;
      expect(remote.files.get(FORMAT_KEY)).toEqual(expected);
      expect(remote.puts).not.toContain(FORMAT_KEY);
    }
    expect(updates).toHaveLength(['original', 'late change', 'lost reply'].includes(mode) ? 1 : 0);
  },
);

it.each(['original', 'advanced', 'hidden', 'removed', 'absent', 'appeared'])(
  'negotiates the remote format against the initial version (%s)', async mode => {
    const { FORMAT_KEY, validateRemoteFormat } = await import('../src/remote-format.ts');
    const remote = new VersionedStorage();
    remote.providerName = () => 'S3';
    const first = Buffer.from('{"format_version":3}');
    const next = Buffer.from(JSON.stringify({
      format_version: 4, min_client: 4, checkpoint: {
        generation: 9, shard_cursors: { peer: 43 }, complete: true, full_listing_verified: true,
      },
    }));
    if (mode !== 'absent' && mode !== 'appeared') remote.files.set(FORMAT_KEY, first);
    const get = remote.get;
    let reads = 0;
    remote.get = async key => {
      const bytes = await get(key);
      if (key === FORMAT_KEY && ++reads === 1) {
        if (mode === 'removed') remote.files.delete(key);
        if (mode === 'advanced' || mode === 'hidden' || mode === 'appeared') remote.files.set(key, next);
      }
      return mode === 'hidden' && key === FORMAT_KEY && reads === 2 ? null : bytes;
    };
    const pending = validateRemoteFormat(remote.cloud(), true, options);
    if (mode === 'original' || mode === 'absent') {
      expect((await pending).format_version).toBe(4);
      expect(remote.puts.filter(k => k === FORMAT_KEY)).toHaveLength(1);
    } else {
      await expect(pending).rejects.toThrow('E_SYNC_MANIFEST_CONFLICT');
      expect(remote.puts).not.toContain(FORMAT_KEY);
      expect(remote.files.get(FORMAT_KEY)).toEqual(mode === 'removed' ? undefined : next);
    }
  },
);

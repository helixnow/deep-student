import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { createTestHost } from './host-fixture.ts';
import type { CloudStorage } from '../../sync-providers/api.ts';
import { deviceIdShortHash } from '../../sync-providers/api.ts';
import sync from '../index.ts';
import { createPayloadCodec, type SyncService, type SyncCursorStore } from '../api.ts';
import { FORMAT_KEY, parseFormatDescriptor, descriptorToJson } from '../src/remote-format.ts';
import { hasUnappliedRemoteChanges, INSTANCE_KEY } from '../src/change-availability.ts';
import { deviceManifestKey, readDeviceManifests } from '../src/remote-manifest.ts';
import { createManifest, detectConflicts } from '../src/merge.ts';
import { schemaMismatchError } from '../src/manifest-upload.ts';
import { parseChangeKey, parseVersionFromKey, listAllChangeKeys, changeSequenceInventory, pathDeviceAliases, missingSequenceIsProven } from '../src/change-keys.ts';
import { compression } from '../../../platform/native/compression/index.ts';
import { pendingChangesFromEntries } from '../src/change-log.ts';
import { executeDownloadWithProgress, executeBidirectionalWithProgress, type SyncPassOptions } from '../src/record-progress.ts';
import { OptionalEmitter } from '../src/emitter.ts';

class Cloud {
  files = new Map<string, Uint8Array>();
  writes: string[] = [];
  reads: string[] = [];
  afterList?: (prefix: string) => void;
  afterPut?: (key: string) => void;
  truncatedPrefix: string | null = null;
  seed(key: string, value: unknown) { this.files.set(key, Buffer.from(JSON.stringify(value))); }
  providerName() { return 'memory'; }
  instanceBindingHint() { return 'memory:remote-protocol'; }
  async get(key: string) { this.reads.push(key); return this.files.get(key) ?? null; }
  async put(key: string, data: Uint8Array) {
    this.writes.push(key);
    this.files.set(key, data.slice());
    this.afterPut?.(key);
  }
  async listOutcome(prefix: string) {
    const files = [...this.files].filter(([key]) => key.startsWith(prefix))
      .map(([key, data]) => ({ key, size: data.length, lastModified: '' }));
    this.afterList?.(prefix);
    return { files, truncated: this.truncatedPrefix === prefix };
  }
  storage(): CloudStorage { return this as unknown as CloudStorage; }
}

let host: Awaited<ReturnType<typeof createTestHost>>;
let service: SyncService;
const codec = await createPayloadCodec(undefined, null);
const options = { deviceId: 'reader', codec };
const instanceCursors = new Map<string, Map<string, bigint>>();
beforeAll(async () => {
  host = await createTestHost({ plugins: [sync], provide: {
    storage: {}, paths: { deviceId: async () => 'reader' },
    syncSupport: { state: {
      bindInstance: () => undefined,
      cursors: (instance: string) => instanceCursors.get(instance) ?? new Map(),
      getCursor: (instance: string, device: string) => instanceCursors.get(instance)?.get(device) ?? 0n,
      isLegacyProcessed: () => false,
      setCursor: () => { throw new Error('download must not acknowledge unapplied records'); },
    } },
  } });
  service = host.ctx.sync;
});
afterAll(async () => { codec.dispose(); await host.dispose(); });

function peer(cloud: Cloud, id: string, version: number, seq = 0) {
  const manifest = { ...createManifest(id, {}), format_version: version, published_max_seq: seq };
  cloud.seed(deviceManifestKey(id), manifest);
  return manifest;
}
function shard(cloud: Cloud, seq: number, v4 = false) {
  const prefix = v4 ? 'data_governance/v4/shards' : 'data_governance/changes';
  const key = `${prefix}/${deviceIdShortHash('writer')}/${String(seq).padStart(12, '0')}-1792755307-operation-id.json.zst`;
  cloud.files.set(key, new Uint8Array());
  return key;
}
function expiredFormat(cloud: Cloud) {
  cloud.seed(FORMAT_KEY, { format_version: 4, min_client: 3, compatibility_lease: {
    expires_at: '2000-01-01T00:00:00Z',
  } });
}

it('unsafe_snapshot_bootstrap_is_disabled', async () => {
  const cloud = new Cloud();
  cloud.seed(FORMAT_KEY, { format_version: 4, min_client: 4 });
  cloud.seed(INSTANCE_KEY, { instance_id: 'snapshot-must-not-hide-gap' });
  peer(cloud, 'writer', 4, 3);
  shard(cloud, 1); shard(cloud, 3);
  const snapshot = 'data_governance/snapshots/vfs/old.json.zst';
  cloud.seed(snapshot, { covered_cursors: { writer: 3 }, rows: {} });
  await expect(service.executeDownload(cloud.storage(), createManifest('reader', {}), 'KeepLatest', options))
    .rejects.toThrow('缺少序号 2');
  expect(cloud.reads).not.toContain(snapshot);
  expect(cloud.writes).toEqual([]);
  expect(instanceCursors.has('snapshot-must-not-hide-gap')).toBe(false);
});

it('regression_c8_upload_path_verifies_size: provider short reads propagate without acknowledgement', async () => {
  const cloud = new Cloud(); cloud.seed(FORMAT_KEY, { format_version: 4, min_client: 4 });
  cloud.seed(INSTANCE_KEY, { instance_id: 'short-read' }); peer(cloud, 'writer', 4, 1);
  const key = shard(cloud, 1); const get = cloud.get.bind(cloud);
  cloud.get = async candidate => { if (candidate === key) throw new Error('截断体不得解码、不得推进水位'); return get(candidate); };
  await expect(service.downloadChanges(cloud.storage(), 0n, null, options)).rejects.toThrow('截断体不得解码、不得推进水位');
  expect(instanceCursors.has('short-read')).toBe(false); expect(cloud.writes).toEqual([]);
});

it.each(['download', 'bidirectional'] as const)('progress_v2_download_paths_enforce_prune_gap_check: %s', async direction => {
  const cloud = new Cloud();
  cloud.seed(FORMAT_KEY, { format_version: 4, min_client: 4 });
  cloud.seed(INSTANCE_KEY, { instance_id: 'progress-gap' });
  peer(cloud, 'writer', 4, 2); shard(cloud, 2);
  const apply = vi.fn(() => { throw new Error('must not apply through a sequence gap'); });
  const pass = { ...options, compression, openState: () => host.ctx.syncSupport.state, application: { apply },
    localStorage: { pathOf: (name: string) => `${host.app.dataDir}/${name}.db` },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as SyncPassOptions;
  const local = createManifest('reader', {}), emitter = new OptionalEmitter(null);
  const result = direction === 'download'
    ? executeDownloadWithProgress(cloud.storage(), local, 'KeepLatest', pass, null, emitter)
    : executeBidirectionalWithProgress(cloud.storage(), [], pendingChangesFromEntries([]), local, 'KeepLatest', pass, null, emitter);
  await expect(result).rejects.toThrow('缺少序号 1');
  expect(apply).not.toHaveBeenCalled(); expect(cloud.writes).toEqual([]);
});

it('bidirectional engine only downloads and returns pending IDs without publishing or acknowledging', async () => {
  const cloud = new Cloud();
  cloud.seed(FORMAT_KEY, { format_version: 4, min_client: 4 });
  cloud.seed(INSTANCE_KEY, { instance_id: 'bidirectional-engine' });
  const pending = pendingChangesFromEntries([{ id: 42, table_name: 'notes', record_id: 'n1', operation: 'Update',
    changed_at: '2026-01-01T00:00:00Z', sync_version: 0 }]);
  const [result, ids, downloaded] = await service.executeBidirectional(cloud.storage(), pending, createManifest('reader', {}), 'KeepLatest', options);
  expect(result).toMatchObject({ direction: 'Bidirectional', success: true, changes_uploaded: 1, changes_downloaded: 0, conflicts_detected: 0, error_message: null });
  expect(ids).toEqual([42]); expect(downloaded.changes).toEqual([]); expect(cloud.writes).toEqual([]);
});

describe('remote format via sync', () => {
  it('v3_format_descriptor_defaults_into_v4_compatible_skeleton', async () => {
    const cloud = new Cloud();
    cloud.seed(FORMAT_KEY, { format_version: 3 });
    const descriptor = await service.validateRemoteFormat(cloud.storage(), false, options);
    expect(descriptor.format_version).toBe(3);
    expect(descriptor.min_reader_version).toBe(3);
    expect(descriptor.features).toEqual([]);
    const serialized = descriptorToJson(descriptor) as Record<string, unknown>;
    expect(serialized.min_client).toBe(3);
    expect(serialized).not.toHaveProperty('min_reader_version');
    const upgraded = await service.validateRemoteFormat(cloud.storage(), true, options);
    expect(upgraded.format_version).toBe(4);
    expect(upgraded.min_reader_version).toBe(3);
    expect(upgraded.compatibility_lease?.holder_device_id).toBe('reader');
  });

  it('v4_migration_requires_every_non_superseded_manifest', async () => {
    const cloud = new Cloud();
    expiredFormat(cloud);
    expect((await service.validateRemoteFormat(cloud.storage(), true, options)).min_reader_version).toBe(3);
    peer(cloud, 'new', 4);
    const old = peer(cloud, 'old', 3);
    expect((await service.validateRemoteFormat(cloud.storage(), true, options)).min_reader_version).toBe(3);
    cloud.seed(deviceManifestKey('old'), { ...old, superseded_by: 'new' });
    const migrated = await service.validateRemoteFormat(cloud.storage(), true, options);
    expect(migrated.min_reader_version).toBe(4);
    expect(migrated.compatibility_lease).toBeNull();
    expect(cloud.writes).toEqual([FORMAT_KEY]);
  });

  it.each([
    { features: null }, { features: 'v4' }, { checkpoint: { complete: 1 } },
    { checkpoint: { full_listing_verified: null } },
    { compatibility_lease: { expires_at: 123 } },
    { checkpoint: { generation: -1 } },
    { min_client: 3, min_reader_version: 3 },
  ])('rejects invalid descriptor fields before writes: %j', async invalid => {
    const cloud = new Cloud(); cloud.seed(FORMAT_KEY, invalid);
    await expect(service.validateRemoteFormat(cloud.storage(), true, options))
      .rejects.toThrow('Database error: 远端 format.json 损坏:');
    expect(cloud.writes).toEqual([]);
  });

  it('rejects out-of-range u64 and retains exact large checkpoint cursors', () => {
    expect(() => parseFormatDescriptor('{"checkpoint":{"generation":18446744073709551616}}')).toThrow();
    const parsed = parseFormatDescriptor('{"checkpoint":{"generation":18446744073709551615,"shard_cursors":{"a":9007199254740993}}}');
    expect(parsed.checkpoint?.generation).toBe(18446744073709551615n);
    expect(parsed.checkpoint?.shard_cursors.a).toBe(9007199254740993n);
  });

  it('rejects future versions and a concurrent upgrade before writing', async () => {
    const cloud = new Cloud(); cloud.seed(FORMAT_KEY, { format_version: 5 });
    await expect(service.validateRemoteFormat(cloud.storage(), true, options)).rejects.toThrow('高于当前客户端 v4');
    cloud.seed(FORMAT_KEY, { format_version: 3 });
    cloud.afterList = () => cloud.seed(FORMAT_KEY, { format_version: 5, min_client: 5 });
    await expect(service.validateRemoteFormat(cloud.storage(), true, options)).rejects.toThrow('协商期间升级到 v5');
    expect(cloud.writes).toEqual([]);
  });

  it('validates readback structurally and rejects changed fields', async () => {
    const cloud = new Cloud();
    const descriptor = parseFormatDescriptor('{"format_version":4,"min_client":4,"checkpoint":{"shard_cursors":{"a":1,"b":2}}}');
    const { writeFormatDescriptor } = await import('../src/remote-format.ts');
    cloud.afterPut = key => cloud.seed(key, { ...descriptorToJson(descriptor) as object,
      checkpoint: { ...descriptor.checkpoint, shard_cursors: { b: 2, a: 1 } },
    });
    await writeFormatDescriptor(cloud.storage(), descriptor);
    cloud.afterPut = key => cloud.seed(key, { format_version: 3 });
    await expect(writeFormatDescriptor(cloud.storage(), descriptor)).rejects.toThrow('写入后远端 format.json 内容不一致');
  });
});

describe('sequence availability via sync', () => {
  const state: SyncCursorStore = { bindInstance: () => undefined, cursors: () => new Map() };
  it.each([
    [[2], 2, 1], [[1, 3], 3, 2], [[1], 2, 2], [[], 1, 1],
  ] as const)('sequence_gap_preflight_catches_prefix_middle_tail_and_entire_missing_logs: %j', async (seqs, published, expected) => {
    const cloud = new Cloud(); peer(cloud, 'writer', 4, published);
    cloud.seed(INSTANCE_KEY, { instance_id: 'instance' });
    for (const seq of seqs) shard(cloud, seq);
    const result = await service.detectChangeLogGaps(cloud.storage(), options, () => state);
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps[0]!.expected_seq).toBe(BigInt(expected));
    expect(cloud.writes).toEqual([]);
    await expect(service.downloadChanges(cloud.storage(), 0n, null, options)).rejects.toThrow('缺少序号');
  });

  it.each([false, true])('sequence_gap_preflight_allows_publication_after_listing: v4=%s', async v4 => {
    const cloud = new Cloud(); peer(cloud, 'writer', 4, 1); shard(cloud, 1);
    const prefix = v4 ? 'data_governance/v4/shards' : 'data_governance/changes';
    const publish = vi.fn((listed: string) => {
      if (listed !== prefix) return;
      shard(cloud, 2, v4); peer(cloud, 'writer', 4, 2);
      cloud.afterList = undefined;
    });
    cloud.afterList = publish;
    const result = await service.detectChangeLogGaps(cloud.storage(), options, () => state);
    expect(result.gaps).toEqual([]);
    expect(publish).toHaveBeenCalledWith(prefix);
    expect(cloud.afterList).toBeUndefined();
    const manifests = await readDeviceManifests(cloud.storage(), options);
    expect(manifests.get('writer')!.published_max_seq).toBe(2);
    const inventory = changeSequenceInventory(await listAllChangeKeys(cloud.storage()), manifests, 'reader');
    expect(inventory.sequences.get('writer')!.sort()).toEqual([1n, 2n]);
    expect((await service.detectChangeLogGaps(cloud.storage(), options, () => state)).gaps).toEqual([]);
  });

  it('legacy_timestamp_distance_alone_is_not_a_proven_prune_gap', async () => {
    const cloud = new Cloud();
    cloud.files.set('data_governance/changes/peer/1792755307.json.zst', new Uint8Array());
    const open = vi.fn(() => state);
    const report = await service.detectChangeLogGaps(cloud.storage(), options, open);
    expect(report.gaps).toEqual([]);
    expect(report.min_available_version).toBe(1792755307n);
    expect(cloud.files.has(INSTANCE_KEY)).toBe(false);
    expect(cloud.files.has(FORMAT_KEY)).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(cloud.writes).toEqual([]);
  });

  it('binds the exact instance before reading cursors and never acknowledges', async () => {
    const cloud = new Cloud(); cloud.seed(INSTANCE_KEY, { instance_id: ' instance ' });
    peer(cloud, 'writer', 4, 3); shard(cloud, 3);
    const calls: string[] = [];
    const store: SyncCursorStore = {
      bindInstance: (id, provider, hint) => calls.push(`${id}:${provider}:${hint}`),
      cursors: id => { calls.push(id); return new Map([['writer', 2n]]); },
    };
    expect((await service.detectChangeLogGaps(cloud.storage(), options, () => store)).gaps).toEqual([]);
    expect(calls).toEqual(['instance:memory:memory:remote-protocol', 'instance']);
    expect(cloud.writes).toEqual([]);
  });
});

it('regression_c4_dedupe_keeps_last', async () => {
  const cloud = new Cloud(); peer(cloud, 'writer', 4, 1);
  const key = shard(cloud, 1);
  cloud.seed(key, { device_id: 'writer', total_count: 3, changes: [1, 2, 1].map((x, index) => ({
    table_name: 'items', record_id: 'r1', operation: 'Update', data: { x },
    changed_at: '2026-01-01T00:00:00Z', change_log_id: index + 1,
  })) });
  const result = await service.downloadChanges(cloud.storage(), 0n, null, options);
  expect(result.changes).toHaveLength(2);
  expect(result.changes[1]!.change_log_id).toBe(3);
  expect(result.changes[1]!.data).toEqual({ x: 1 });
  expect(result.changes[0]!.data).toEqual({ x: 2 });
  expect(result.cursor_advancements.get('writer')).toBe(1n);
});

it('regression_c4_dedupe_distinct_kept', async () => {
  const cloud = new Cloud(); peer(cloud, 'writer', 4, 1); const key = shard(cloud, 1);
  cloud.seed(key, { device_id: 'writer', total_count: 3, changes: [['r1', 1], ['r2', 1], ['r1', 2]].map(([id, x], index) => ({
    table_name: 'items', record_id: id, operation: 'Update', data: { x },
    changed_at: '2026-01-01T00:00:00Z', change_log_id: index + 1,
  })) });
  const result = await service.downloadChanges(cloud.storage(), 0n, null, options);
  expect(result.changes).toHaveLength(3);
  expect(result.changes.map(change => change.change_log_id)).toEqual([1, 2, 3]);
});

it('v4 parsing keeps the full UUID operation identity', () => {
  const uuid = '550e8400-e29b-41d4-a716-446655440000';
  expect(parseChangeKey(`data_governance/v4/shards/peer/000000000043-1707500001-${uuid}.json.zst`))
    .toEqual({ kind: 'v4Shard', deviceId: 'peer', seq: 43n, version: 1707500001n, operationId: uuid });
});

it.each([
  ['test_parse_version_from_key_with_nonce', '12345-acde.json', 12345n],
  ['test_parse_version_from_key_legacy_no_nonce', '1707500000.json', 1707500000n],
  ['test_parse_version_from_key_seconds_with_nonce', '1707500000-550e8400-e29b-41d4-a716-446655440000.json', 1707500000n],
  ['test_parse_version_from_key_zst_with_nonce', '1707500000-550e8400-e29b-41d4-a716-446655440000.json.zst', 1707500000n],
  ['test_parse_version_from_key_zst_legacy_no_nonce', '1707500000.json.zst', 1707500000n],
] as const)('%s', (_title, file, expected) => {
  expect(parseVersionFromKey(`data_governance/changes/device-1/${file}`)).toBe(expected);
});

it('test_parse_version_from_key_invalid', () => {
  for (const key of ['', 'no-slash', 'data_governance/changes/device-1/notanumber.json', 'data_governance/changes/device-1/abc.json.zst']) {
    expect(parseVersionFromKey(key)).toBeNull();
  }
});

it('fresh_device_cursor_zero_is_not_a_prune_gap', () => {
  expect(service.hasPruneGap(0n, 1n)).toBe(false);
  expect(service.hasPruneGap(0n, 42n)).toBe(false);
  expect(service.hasPruneGap(3n, 4n)).toBe(true);
  expect(missingSequenceIsProven(1n, 1n, 1n)).toBe(false);
  expect(missingSequenceIsProven(1n, 2n, 0n)).toBe(true);
  expect(missingSequenceIsProven(6n, 7n, 5n)).toBe(true);
});

it('reads older chat rows after rebuilding local search without accepting unknown or newer schemas', () => {
  const manifest = (schema_version: number) => createManifest('peer', {
    chat_v2: { schema_version, data_version: 0, checksum: 'same' },
  });
  const current = manifest(20261228);
  for (const previous of [20261201, 20261202, 20261227]) {
    expect(detectConflicts(current, manifest(previous)).needs_migration).toBe(false);
    expect(detectConflicts(manifest(previous), current).needs_migration).toBe(true);
  }
  for (const unknown of [20261111, 20261203, 20261229]) {
    expect(detectConflicts(current, manifest(unknown)).needs_migration).toBe(true);
  }
});

it('downloads chat rows from a peer with local goal limits after indexing search', async () => {
  const manifest = (id: string, version: number) => createManifest(id, {
    chat_v2: { schema_version: version, data_version: 0, checksum: 'same' },
  });
  const cloud = new Cloud();
  cloud.seed(INSTANCE_KEY, { instance_id: 'history' });
  cloud.seed(FORMAT_KEY, { format_version: 4, min_client: 4 });
  cloud.seed(deviceManifestKey('writer'), { ...manifest('writer', 20261227), published_max_seq: 1 });
  cloud.seed(shard(cloud, 1), { total_count: 1, device_id: 'writer', source_seq: 1, format_version: 3, changes: [{
    database_name: 'chat_v2', table_name: 'chat_v2_sessions', record_id: 'study', operation: 'Insert',
    data: { id: 'study', mode: 'chat' }, changed_at: '2026-11-30T00:00:00Z',
  }] });
  const [, result] = await service.executeDownload(cloud.storage(), manifest('reader', 20261228), 'KeepLatest', options);
  expect(result.changes).toMatchObject([{ table_name: 'chat_v2_sessions', record_id: 'study' }]);
  cloud.seed(deviceManifestKey('writer'), { ...manifest('writer', 20261228), published_max_seq: 1 });
  await expect(service.executeDownload(cloud.storage(), manifest('reader', 20261227), 'KeepLatest', options))
    .rejects.toThrow('chat_v2 (local=20261227, cloud=20261228)');
});

it('accepts only known backward-compatible versions and still blocks old clients and unrelated migrations', async () => {
  const state = (schema_version: number) => ({ schema_version, data_version: 0, checksum: 'same' });
  const previous = { mistakes: state(20261201), chat_v2: state(20261201), vfs: state(20261129) };
  const current = { mistakes: state(20261219), chat_v2: state(20261227), vfs: state(20261202) };
  const cloud = new Cloud();
  cloud.seed(INSTANCE_KEY, { instance_id: 'history' });
  cloud.seed(FORMAT_KEY, { format_version: 4, min_client: 4 });
  cloud.seed(deviceManifestKey('writer'), { ...createManifest('writer', previous), published_max_seq: 1 });
  const key = shard(cloud, 1);
  cloud.seed(key, { total_count: 1, device_id: 'writer', source_seq: 1, format_version: 3, changes: [{
    database_name: 'mistakes', table_name: 'fsrs_review_logs', record_id: 'old-review', operation: 'Insert',
    data: { id: 'old-review', rating: 3 }, changed_at: '2026-11-30T00:00:00Z',
  }] });
  const local = createManifest('reader', current);
  const [, downloaded] = await service.executeDownload(cloud.storage(), local, 'KeepLatest', options);
  expect(downloaded.changes).toMatchObject([{ table_name: 'fsrs_review_logs', record_id: 'old-review' }]);
  const beforeGoalLimits = { ...current, chat_v2: state(20261202) };
  cloud.seed(deviceManifestKey('writer'), { ...createManifest('writer', beforeGoalLimits), published_max_seq: 1 });
  await expect(service.executeDownload(cloud.storage(), local, 'KeepLatest', options)).resolves.toBeDefined();
  cloud.seed(deviceManifestKey('writer'), { ...createManifest('writer', current), published_max_seq: 1 });
  await expect(service.executeDownload(cloud.storage(), createManifest('reader', beforeGoalLimits), 'KeepLatest', options))
    .rejects.toThrow('chat_v2 (local=20261202, cloud=20261227)');
  await expect(service.executeDownload(cloud.storage(), createManifest('reader', previous), 'KeepLatest', options))
    .rejects.toThrow('升级当前客户端');
  cloud.seed(deviceManifestKey('writer'), { ...createManifest('writer', { ...previous, mistakes: state(20261130) }), published_max_seq: 1 });
  await expect(service.executeDownload(cloud.storage(), local, 'KeepLatest', options)).rejects.toThrow('mistakes (local=20261219, cloud=20261130)');
  cloud.seed(deviceManifestKey('newest'), createManifest('newest', current));
  await expect(service.executeDownload(cloud.storage(), local, 'KeepLatest', options)).rejects.toThrow('mistakes (local=20261219, cloud=20261130)');
});

it('never commits the previous cloud instance cursor to a rebuilt instance', async () => {
  const cloud = new Cloud();
  cloud.seed(INSTANCE_KEY, { instance_id: 'old-download' });
  cloud.seed(FORMAT_KEY, { format_version: 4, min_client: 4 });
  peer(cloud, 'writer', 4, 1);
  const key = shard(cloud, 1);
  const seed = (id: string) => cloud.seed(key, { device_id: 'writer', total_count: 1, changes: [{
    table_name: 'notes', record_id: id, operation: 'Insert', data: { id }, changed_at: '2026-01-01T00:00:00Z',
  }] });
  seed('old-note');
  const result = await service.downloadChanges(cloud.storage(), 0n, null, options);
  expect(result.changes[0]!.record_id).toBe('old-note');
  cloud.seed(INSTANCE_KEY, { instance_id: 'new-download' });
  seed('new-note');
  await expect(service.commitDownloadProgress(cloud.storage(), result, options)).rejects.toThrow('云端实例已更换或丢失');
  expect((await service.downloadChanges(cloud.storage(), 0n, null, options)).changes[0]!.record_id).toBe('new-note');
});

it('does not replace damaged instance identity during download', async () => {
  const cloud = new Cloud();
  cloud.seed(INSTANCE_KEY, {});
  cloud.seed(FORMAT_KEY, { format_version: 4, min_client: 4 });
  await expect(service.downloadChanges(cloud.storage(), 0n, null, options)).rejects.toThrow('远端实例标识缺少 instance_id');
  expect(cloud.writes).toEqual([]);
});

it('schema_error_reports_only_real_mismatches_in_stable_order', () => {
  const state = (schema: number, version: number, checksum: string) => ({ schema_version: schema, data_version: version, checksum });
  const local = createManifest('old', { chat_v2: state(20260910, 100, 'local'), vfs: state(20261006, 100, 'vfs'), mistakes: state(20261005, 100, 'mistakes') });
  const cloud = createManifest('new', { chat_v2: state(20260910, 101, 'cloud'), vfs: state(20261023, 101, 'vfs'), mistakes: state(20261006, 101, 'mistakes') });
  const error = schemaMismatchError(detectConflicts(local, cloud))!;
  expect(error.message).not.toContain('chat_v2');
  expect(error.message).toContain('vfs (local=20261006, cloud=20261023)');
  expect(error.message).toContain('升级当前客户端');
  expect(error.message).toContain('[E_SYNC_SCHEMA_LOCAL_OLDER]');
  expect(error.message).not.toContain('已阻止上传');
  expect(error.mismatches.map(item => item.database_name)).toEqual(['mistakes', 'vfs']);
  expect(schemaMismatchError(detectConflicts(cloud, local))!.message).toContain('升级其他设备');
  expect(schemaMismatchError(detectConflicts(cloud, local))!.message).toContain('[E_SYNC_SCHEMA_REMOTE_OLDER]');
  const mixed = createManifest('other', {
    vfs: state(20261023, 101, 'vfs'), mistakes: state(20261003, 99, 'mistakes'),
  });
  const both = schemaMismatchError(detectConflicts(local, mixed))!;
  expect(both.message).toContain('[E_SYNC_SCHEMA_MIXED]');
  expect(both.mismatches).toEqual([
    { database_name: 'mistakes', local: 20261005, cloud: 20261003 },
    { database_name: 'vfs', local: 20261006, cloud: 20261023 },
  ]);
});

it('rebuilt_cloud_ignores_stale_database_versions_and_old_instance_cursors', async () => {
  const cloud = new Cloud();
  instanceCursors.set('old-instance', new Map([['writer', 99n]]));
  cloud.seed(INSTANCE_KEY, { instance_id: 'new-instance' });
  cloud.seed(FORMAT_KEY, { format_version: 4, min_client: 4 });
  const key = shard(cloud, 1);
  cloud.seed(key, { changes: [], total_count: 0, device_id: 'writer', format_version: 3, source_seq: 1, source_device_id: 'writer' });
  cloud.seed(deviceManifestKey('writer'), { ...createManifest('writer', {
    vfs: { schema_version: 20261023, data_version: 100, checksum: 'vfs' },
  }), published_max_seq: 1 });
  const local = createManifest('reader', {
    vfs: { schema_version: 20261023, data_version: 1792755314, checksum: 'vfs' },
    mistakes: { schema_version: 20261005, data_version: 1792655731, checksum: 'mistakes' },
  });
  const report = await service.detectChangeLogGaps(cloud.storage(), options, () => ({ bindInstance: () => undefined, cursors: id => instanceCursors.get(id) ?? new Map() }));
  expect(report.gaps).toEqual([]);
  const [, downloaded] = await service.executeDownload(cloud.storage(), local, 'KeepLatest', options);
  expect(downloaded.cursor_advancements.get('writer')).toBe(1n);
  expect(instanceCursors.get('old-instance')!.get('writer')).toBe(99n);
  expect(instanceCursors.get('new-instance')?.get('writer') ?? 0n).toBe(0n);
});

it.each([false, true])('sequence_gap_download_allows_publication_after_listing: v4=%s', async v4 => {
  const cloud = new Cloud(); peer(cloud, 'writer', 4, 1);
  cloud.seed(FORMAT_KEY, { format_version: 4, min_client: 4 });
  cloud.seed(INSTANCE_KEY, { instance_id: 'download-instance' });
  const firstKey = shard(cloud, 1);
  cloud.seed(firstKey, { changes: [], total_count: 0, device_id: 'writer', format_version: 3, source_seq: 1, source_device_id: 'writer' });
  const prefix = v4 ? 'data_governance/v4/shards' : 'data_governance/changes';
  cloud.afterList = listed => {
    if (listed !== prefix) return;
    const key = shard(cloud, 2, v4);
    cloud.seed(key, { changes: [], total_count: 0, device_id: 'writer', format_version: v4 ? 4 : 3,
      source_seq: 2, source_device_id: 'writer', operation_id: v4 ? 'operation-id' : null });
    peer(cloud, 'writer', 4, 2); cloud.afterList = undefined;
  };
  const first = await service.downloadChanges(cloud.storage(), 0n, null, options);
  expect(cloud.afterList).toBeUndefined();
  expect(first.cursor_advancements.get('writer')).toBe(1n);
  const second = await service.downloadChanges(cloud.storage(), 0n, null, options);
  expect(second.cursor_advancements.get('writer')).toBe(2n);
  // The injected state rejects all setCursor calls; raw state remains zero across both reads.
});

describe('shards visible before the writer manifest', () => {
  const path = deviceIdShortHash('writer');
  const other = deviceIdShortHash(path);

  function unpublished(instance: string, seq: number, v4: boolean) {
    const cloud = new Cloud();
    cloud.seed(FORMAT_KEY, { format_version: 4, min_client: 4 });
    cloud.seed(INSTANCE_KEY, { instance_id: instance, format_version: 4 });
    const key = shard(cloud, seq, v4);
    const payload = {
      device_id: 'writer', source_device_id: 'writer', source_seq: seq,
      format_version: v4 ? 4 : 3, operation_id: v4 ? 'operation-id' : null,
      total_count: 1, changes: [{ table_name: 'todo_lists', record_id: 'x',
        operation: 'Insert', data: { id: 'x' }, changed_at: '2026-01-01T00:00:00Z' }],
    };
    cloud.seed(key, payload);
    return { cloud, key, payload };
  }

  it.each([false, true])('acknowledges only the writer and its path across retries (v4=%s)', async v4 => {
    const instance = 'unpublished-' + v4;
    const { cloud } = unpublished(instance, 1, v4);
    const first = await service.downloadChanges(cloud.storage(), 0n, null, options);
    expect(first.changes[0]?.source_device_id).toBe('writer');
    expect(first.cursor_advancements).toEqual(new Map([['writer', 1n], [path, 1n]]));
    instanceCursors.set(instance, first.cursor_advancements);
    peer(cloud, 'writer', 4, 1);
    expect((await service.downloadChanges(cloud.storage(), 0n, null, options)).changes).toEqual([]);
    expect(await hasUnappliedRemoteChanges(cloud.storage(), options, host.ctx.syncSupport.state)).toBe(false);
  });

  it('does not borrow an unrelated device cursor for an unresolved path', async () => {
    const instance = 'unpublished-separate';
    const { cloud, key } = unpublished(instance, 1, false);
    const previous = new Map([[other, 1n]]);
    instanceCursors.set(instance, previous);
    expect(await hasUnappliedRemoteChanges(cloud.storage(), options, host.ctx.syncSupport.state)).toBe(true);
    const first = await service.downloadChanges(cloud.storage(), 0n, null, options);
    expect(cloud.reads).toContain(key);
    expect(first.changes).toHaveLength(1);
    expect(first.cursor_advancements.has(other)).toBe(false);
    expect(previous).toEqual(new Map([[other, 1n]]));
  });

  it('reports a missing prefix even when a second hash matches another cursor', async () => {
    const instance = 'unpublished-gap';
    const { cloud } = unpublished(instance, 2, true);
    instanceCursors.set(instance, new Map([[other, 1n]]));
    const report = await service.detectChangeLogGaps(cloud.storage(), options, () => host.ctx.syncSupport.state);
    expect(report.gaps).toMatchObject([{ device_id: path, expected_seq: 1n }]);
    await expect(service.downloadChanges(cloud.storage(), 0n, null, options)).rejects.toThrow('缺少序号 1');
  });

  it('accepts older payloads without treating their path as a new device', async () => {
    const { cloud, key, payload } = unpublished('unpublished-old', 1, false);
    cloud.seed(key, { ...payload, source_device_id: undefined, source_seq: undefined });
    const old = await service.downloadChanges(cloud.storage(), 0n, null, options);
    expect(old.cursor_advancements).toEqual(new Map([['writer', 1n], [path, 1n]]));
    cloud.seed(key, { ...payload, device_id: path, source_device_id: undefined, source_seq: undefined });
    const unresolved = await service.downloadChanges(cloud.storage(), 0n, null, options);
    expect(unresolved.cursor_advancements).toEqual(new Map([[path, 1n]]));
  });

  it.each(['writer', path])('keeps a verified raw writer %s across a switch to hashed paths', async writer => {
    const instance = 'unpublished-raw-' + writer;
    const { cloud, key, payload } = unpublished(instance, 1, false);
    cloud.files.delete(key);
    const raw = key.replace('/' + path + '/', '/' + writer + '/');
    cloud.seed(raw, { ...payload, device_id: writer, source_device_id: writer });
    const first = await service.downloadChanges(cloud.storage(), 0n, null, options);
    const hashed = deviceIdShortHash(writer);
    expect(first.cursor_advancements).toEqual(new Map([[writer, 1n], [hashed, 1n]]));
    instanceCursors.set(instance, first.cursor_advancements);
    cloud.files.delete(raw);
    const next = shard(cloud, 2, true);
    cloud.files.delete(next);
    cloud.seed(next.replace('/' + path + '/', '/' + hashed + '/'), {
      ...payload, device_id: writer, source_device_id: writer, source_seq: 2, format_version: 4, operation_id: 'operation-id',
    });
    const second = await service.downloadChanges(cloud.storage(), 0n, null, options);
    expect(second.changes.map(c => c.source_seq)).toEqual([2n]);
    expect(second.cursor_advancements).toEqual(new Map([[writer, 2n], [hashed, 2n]]));
  });

  it('never derives a second alias from a path repeated only as the source', async () => {
    const { cloud, key, payload } = unpublished('unpublished-path-source', 1, true);
    cloud.seed(key, { ...payload, source_device_id: path });
    const result = await service.downloadChanges(cloud.storage(), 0n, null, options);
    expect(result.cursor_advancements).toEqual(new Map([['writer', 1n], [path, 1n]]));
  });

  it.each(['v3', 'v4', 'old'])('rejects a %s shard when the path belongs to a different declared writer', async kind => {
    const { cloud, key, payload } = unpublished('conflicting-owner-' + kind, 1, kind === 'v4');
    peer(cloud, path, 4, 0);
    if (kind === 'old') cloud.seed(key, { ...payload, source_device_id: undefined, source_seq: undefined });
    await expect(service.downloadChanges(cloud.storage(), 0n, null, options)).rejects.toThrow('device');
    expect(cloud.writes).toEqual([]);
    cloud.files.delete(key);
    peer(cloud, path, 4, 1);
    cloud.seed(key.replace('/' + path + '/', '/' + other + '/'), { ...payload, device_id: path, source_device_id: path });
    const actual = await service.downloadChanges(cloud.storage(), 0n, null, options);
    expect(actual.changes).toHaveLength(1);
    expect(actual.cursor_advancements).toEqual(new Map([[path, 1n], [other, 1n]]));
  });

  it('recognizes a prior path cursor in a mixed listing with no manifest', async () => {
    const instance = 'mixed-paths';
    const { cloud, key, payload } = unpublished(instance, 2, false);
    cloud.seed(key.replace('/' + path + '/', '/writer/').replace('000000000002-', '000000000003-'),
      { ...payload, source_seq: 3, changes: [{ ...payload.changes[0], record_id: 'y', data: { id: 'y' } }] });
    instanceCursors.set(instance, new Map([[path, 1n]]));
    const result = await service.downloadChanges(cloud.storage(), 0n, null, options);
    expect(result.changes.map(c => c.source_seq)).toEqual([2n, 3n]);
    expect(result.cursor_advancements).toEqual(new Map([['writer', 3n], [path, 3n]]));
  });

  it.each(['', '  '])('uses the raw manifest filename with a blank writer (%j)', async empty => {
    const instance = 'blank-writer-' + empty.length;
    const { cloud, key, payload } = unpublished(instance, 1, false);
    cloud.seed('data_governance/manifests/writer.json', { ...createManifest(empty, {}), published_max_seq: 1 });
    cloud.seed(key, { ...payload, device_id: '', source_device_id: undefined, source_seq: undefined });
    const result = await service.downloadChanges(cloud.storage(), 0n, null, options);
    expect(result.cursor_advancements).toEqual(new Map([['writer', 1n], [path, 1n]]));
    instanceCursors.set(instance, result.cursor_advancements);
    expect((await service.downloadChanges(cloud.storage(), 0n, null, options)).changes).toEqual([]);
    expect(await hasUnappliedRemoteChanges(cloud.storage(), options, host.ctx.syncSupport.state)).toBe(false);
  });

  it('uses an explicit verified source when the device field is empty', async () => {
    const { cloud, key, payload } = unpublished('source-only', 1, false);
    cloud.seed(key, { ...payload, device_id: '' });
    const result = await service.downloadChanges(cloud.storage(), 0n, null, options);
    expect(result.cursor_advancements).toEqual(new Map([['writer', 1n], [path, 1n]]));
  });

  it('keeps an unordered legacy path out of another writer’s sequence group', async () => {
    const instance = 'legacy-directory';
    const { cloud, key, payload } = unpublished(instance, 1, false);
    cloud.seed(key, { ...payload, device_id: path, source_device_id: path });
    const legacy = 'data_governance/changes/writer/1707500000.json';
    cloud.seed(legacy, { device_id: 'writer', changes: [], total_count: 0 });
    const first = await service.downloadChanges(cloud.storage(), 0n, null, options);
    expect(first.legacy_processed_keys).toEqual([legacy]);
    expect(first.cursor_advancements).toEqual(new Map([[path, 1n], [other, 1n]]));
    instanceCursors.set(instance, first.cursor_advancements);
    expect((await service.downloadChanges(cloud.storage(), 0n, null, options)).changes).toEqual([]);
  });

  it('preserves the alias of a short device ID confirmed by its manifest', async () => {
    const { cloud, key, payload } = unpublished('short-raw-device', 1, false);
    peer(cloud, path, 4, 1);
    cloud.seed(key, { ...payload, device_id: path, source_device_id: path });
    const result = await service.downloadChanges(cloud.storage(), 0n, null, options);
    expect(result.cursor_advancements).toEqual(new Map([[path, 1n], [other, 1n]]));
  });
});

it('decodes real zstd and verifies v4 operation identity without acknowledging', async () => {
  const cloud = new Cloud(); peer(cloud, 'writer', 4, 1); const key = shard(cloud, 1, true);
  const payload = { changes: [], total_count: 0, device_id: 'writer', source_device_id: 'writer',
    source_seq: 1, format_version: 4, operation_id: 'operation-id' };
  cloud.files.set(key, await compression.zstdEncode(Buffer.from(JSON.stringify(payload))));
  expect((await service.downloadChanges(cloud.storage(), 0n, null, options)).cursor_advancements.get('writer')).toBe(1n);
  cloud.seed(key, { ...payload, operation_id: 'operation' });
  await expect(service.downloadChanges(cloud.storage(), 0n, null, options)).rejects.toThrow('v4 变更分片 operation_id/format 与路径不一致');
});

it('does not acknowledge a listed legacy object that became unavailable during the pull', async () => {
  const cloud = new Cloud();
  const key = 'data_governance/changes/peer/1707500000.json';
  cloud.seed(key, { device_id: 'peer', changes: [], total_count: 0 });
  const get = cloud.get.bind(cloud);
  cloud.get = candidate => candidate === key ? Promise.resolve(null) : get(candidate);
  await expect(service.downloadChanges(cloud.storage(), 0n, null, options)).rejects.toThrow('legacy 云端变更文件缺失');
});

it.each([{ total_count: 1 }, { format_version: 5 }])('rejects an incomplete or unsupported change payload before acknowledgement (%j)', async fields => {
  const cloud = new Cloud();
  peer(cloud, 'writer', 4, 1);
  const key = shard(cloud, 1);
  cloud.seed(key, { device_id: 'writer', total_count: 0, changes: [], ...fields });
  await expect(service.downloadChanges(cloud.storage(), 0n, null, options)).rejects.toThrow('已停在安全点');
});

it('test_version_space_compatibility_seconds', async () => {
  const cloud = new Cloud();
  for (const [version, id] of [[1707500000, 'fresh'], [1707300000, 'stale']] as const) {
    cloud.seed(`data_governance/changes/peer/${version}.json`, {
      device_id: 'peer', total_count: 1, changes: [{ table_name: 'notes', record_id: id,
        operation: 'Update', data: { id }, changed_at: '2026-01-01T00:00:00Z' }],
    });
  }
  const result = await service.downloadChanges(cloud.storage(), 1707400000n, null, options);
  expect(result.changes.map(change => change.record_id)).toEqual(['fresh']);
  expect(result.changes[0]!.source_seq).toBe(1707500000n);
  expect(result.legacy_processed_keys).toEqual(['data_governance/changes/peer/1707500000.json']);
});

it('path_aliases_merge_raw_and_hashed_prefixes', () => {
  const raw = 'device-peer'; const hashed = deviceIdShortHash(raw);
  const aliases = pathDeviceAliases(new Set([raw, hashed, 'unrelated']));
  expect(aliases.get(hashed)).toBe('device-peer');
  expect(aliases.get(raw)).toBe('device-peer');
  expect(aliases.has('unrelated')).toBe(false);
});

it('is_own_change_file_accepts_hashed_and_legacy_raw_prefix', () => {
  const key = (id: string) => `data_governance/changes/${id}/000000000001-1707500000-nonce.json.zst`;
  const hashed = deviceIdShortHash('device-1'); const other = deviceIdShortHash('device-2');
  expect(changeSequenceInventory([key(hashed)], new Map(), 'device-1').sequences.size).toBe(0);
  expect(changeSequenceInventory([key('device-1')], new Map(), 'device-1').sequences.size).toBe(0);
  expect(changeSequenceInventory([key(other)], new Map(), 'device-1').sequences.get(other)).toEqual([1n]);
});

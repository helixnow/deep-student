import { CommandError } from '../../../kernel/api.ts';
import { dbJsonEquals } from '../../../platform/util/lossless-json.ts';
import { syncGovernance } from '../../backup/api.ts';
import { deviceIdShortHash, type CloudStorage, type RuntimeCloudStorageConfig } from '../../sync-providers/api.ts';
import { missingRecordIndex } from '../repository/missing-records.ts';
import { validateSyncRegistryDrift } from '../repository/registry-preflight.ts';
import { readRemoteInstanceId } from './change-availability.ts';
import type { EngineChange } from './change-payload.ts';
import { listAllChangeKeys, parseChangeKey, pathIdMatchesDevice } from './change-keys.ts';
import { assertNotInMaintenance } from './cloud-runtime.ts';
import { collectFullSnapshotChanges } from './collect-sync-changes.ts';
import type { SyncContext } from './dependencies.ts';
import { readVerifiedChangeShard } from './download-changes.ts';
import { checkedUploadManifests } from './manifest-upload.ts';
import type { SyncManifest } from './merge.ts';
import { createPayloadCodec } from './payload.ts';
import { validateRemoteFormat, type ValidateRemoteFormatOptions } from './remote-format.ts';
import { getSyncStatus } from './status.ts';
import { collectLocalManifest } from './transfer-commands.ts';

const stale = () => new CommandError('[E_SYNC_SUPPLEMENT_STALE] 补传预检已失效，请重新检查。');
const needsSync = () => new Error('[E_SYNC_SUPPLEMENT_NEEDS_SYNC] 请先完成双向同步并处理冲突或隔离记录。');
const unsafe = (detail: string) => new Error('[E_SYNC_SUPPLEMENT_UNSAFE_HISTORY] ' + detail);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

type ScanOptions = ValidateRemoteFormatOptions & { isCancelled: () => boolean };

/** A pull cursor is sufficient for incremental sync but cannot prove that
 * an absent row never existed. Require contiguous, fully published shards
 * from every writer, including this device and any already-consumed shards. */
export async function readFullHistory(
  ctx: SyncContext, cloud: CloudStorage, local: SyncManifest, options: ScanOptions,
  index: { observe(row: EngineChange, acknowledged: boolean): void },
  mode: 'supplement' | 'pending-conflict' = 'supplement',
) {
  const { checkpoint } = await validateRemoteFormat(cloud, false, options);
  if (checkpoint && (checkpoint.complete || checkpoint.generation || checkpoint.compaction_marker_key
      || Object.keys(checkpoint.shard_cursors).length)) throw unsafe('云端已生成同步检查点。');
  const v5 = await cloud.listOutcome('sync-v5');
  if (v5.truncated || v5.files.length) throw unsafe('V5 存储无法用旧版记录分片证明全部历史。');
  const instance = await readRemoteInstanceId(cloud, true);
  if (!instance) throw unsafe('云目录缺少同步实例标识。');
  const manifests = await checkedUploadManifests(cloud, local, options);
  const aliases = new Map<string, SyncManifest>();
  for (const source of manifests.values()) {
    if (source.status !== 'Complete' || Object.keys(source.snapshot_seen).length
        || !source.device_id || source.format_version < 3 || source.format_version > 4) {
      throw unsafe('设备清单不完整或包含未知格式。');
    }
    // Ordinary restore rotates the identity even when the original device
    // never uploaded. Its old manifest may still own published shards.
    for (const [database, data] of Object.entries(source.databases)) {
      if (!Object.hasOwn(local.databases, database)
          || data.schema_version > local.databases[database]!.schema_version) {
        throw unsafe('设备清单的数据库结构超出本机可读版本。');
      }
    }
    for (const alias of [source.device_id, deviceIdShortHash(source.device_id)]) {
      if (aliases.has(alias)) throw unsafe('设备清单存在多个别名。');
      aliases.set(alias, source);
    }
  }
  for (const source of manifests.values()) {
    const visited = new Set<string>();
    let active = source;
    while (active.superseded_by != null) {
      visited.add(active.device_id);
      const successor = aliases.get(active.superseded_by);
      if (!successor || visited.has(successor.device_id)) throw unsafe('设备替代关系不完整。');
      active = successor;
    }
    for (const [id, high] of Object.entries(source.cursors)) {
      const owner = aliases.get(id);
      if (high > 0 && (!owner || BigInt(owner.published_max_seq) < BigInt(high))) throw unsafe('设备清单引用的历史已缺失。');
    }
  }

  const keys = await listAllChangeKeys(cloud);
  if (!keys.length) throw unsafe('没有完整的变更分片，请在空目录使用初始化。');
  const state = ctx.syncSupport.state;
  const ownHigh = state.publishedMaxSeq(instance, options.deviceId);
  const sequences = new Map<string, Set<bigint>>();
  const shards = keys.map(key => {
    const path = parseChangeKey(key);
    if (!path || path.kind === 'legacy') throw unsafe('含旧版无序变更，无法核对删除历史。');
    const owner = aliases.get(path.deviceId);
    // A local shard can outlive its verification GET or final manifest
    // PUT. Let an ordinary pass finish publication before a pending owner
    // decision; never treat a missing read-back as proof of safe history.
    if (pathIdMatchesDevice(path.deviceId, options.deviceId)
        && path.seq > BigInt(owner?.published_max_seq ?? 0)
        && (path.seq <= ownHigh || mode === 'pending-conflict')) throw needsSync();
    if (!owner || path.seq < 1n || path.seq > BigInt(owner.published_max_seq)) throw unsafe('分片缺少对应的发布清单。');
    const seen = sequences.get(owner.device_id) ?? new Set<bigint>();
    if (seen.has(path.seq)) throw unsafe('同一设备出现重复分片序号。');
    seen.add(path.seq);
    sequences.set(owner.device_id, seen);
    return { key, owner, seq: path.seq };
  });

  const acknowledged = new Map<string, bigint>();
  for (const { device_id: id, published_max_seq: high } of manifests.values()) {
    if (BigInt(sequences.get(id)?.size ?? 0) !== BigInt(high)) throw unsafe('从首条记录开始的分片不连续。');
    const seen = id === options.deviceId ? ownHigh : state.getCursor(instance, id);
    acknowledged.set(id, seen);
    if (mode === 'supplement' && seen !== BigInt(high)) throw needsSync();
  }
  for (const [id, cursor] of state.cursors(instance)) {
    if (cursor > 0n && BigInt(aliases.get(id)?.published_max_seq ?? 0) < cursor) throw unsafe('本机游标已超过云端可见记录。');
    const device = aliases.get(id)?.device_id;
    if (device && cursor > (acknowledged.get(device) ?? 0n)) acknowledged.set(device, cursor);
  }

  for (const { key, owner, seq } of shards) {
    if (options.isCancelled()) throw new Error('同步已取消');
    const payload = await readVerifiedChangeShard(cloud, key, owner.device_id, seq, options, ctx.nativeCompression);
    if (!payload.changes.length || payload.format_version < 3n || payload.device_id !== owner.device_id
        || payload.source_device_id !== owner.device_id || payload.source_seq !== seq) {
      throw unsafe('变更分片的来源或序号不明确。');
    }
    for (const row of payload.changes) {
      if (!row.database_name || !Object.hasOwn(owner.databases, row.database_name)) throw unsafe('记录缺少完整数据库标识。');
      if ((row.source_device_id != null && row.source_device_id !== owner.device_id)
          || (row.source_seq != null && BigInt(row.source_seq) !== seq)) throw unsafe('历史记录与所属分片的来源不符。');
      if (row.operation === 'Delete' ? row.data != null : row.hard_delete) throw unsafe('删除标记与历史记录内容不符。');
      index.observe(mode === 'supplement' ? row : { ...row, source_device_id: owner.device_id, source_seq: seq },
        seq <= (acknowledged.get(owner.device_id) ?? 0n));
    }
  }
  return { instance, keys };
}

function target(ctx: SyncContext, config: RuntimeCloudStorageConfig, cloud: CloudStorage, deviceId: string): string {
  // Include the account even when the provider's binding hint only identifies
  // the bucket. Never retain passwords, tokens or the encryption passphrase.
  return JSON.stringify([deviceId, ctx.storage.locations.activeDir, cloud.providerName(), cloud.instanceBindingHint(),
    config.root, config.provider, config.webdav?.endpoint, config.webdav?.username,
    config.s3?.endpoint, config.s3?.bucket, config.s3?.accessKeyId, config.s3?.region, config.s3?.pathStyle,
    config.ftp?.host, config.ftp?.port, config.ftp?.username, config.ftp?.useTls, Boolean(config.encryptionPassword)]);
}
async function plan(ctx: SyncContext, cloud: CloudStorage, local: SyncManifest, options: ScanOptions) {
  const status = await getSyncStatus(ctx.storage, ctx.paths);
  if (status.partial || status.has_pending_changes) throw needsSync();
  const index = missingRecordIndex(ctx.storage);
  let remote;
  try { remote = await readFullHistory(ctx, cloud, local, options, index); }
  catch (error) {
    if (options.isCancelled() || message(error).includes('[E_SYNC_SUPPLEMENT_')) throw error;
    throw unsafe(message(error));
  }
  // A restored conflict permits only an empty result. Use the ordinary
  // read-only scan in that case, leaving initialization's conflict guard intact.
  const snapshot = await collectFullSnapshotChanges(ctx.storage, null, {
    readOnly: true, initializeEmpty: !index.hasRestoredConflicts,
  });
  return { ...remote, ...index.select(snapshot) };
}

// Keep one outstanding preview only in the live plugin. The user's approval
// binds the actual row values, not just the totals or a local wall-clock time.
type Plan = Awaited<ReturnType<typeof plan>>;
const previews = new WeakMap<SyncContext, { id: string; target: string; plan: Plan }>();
export function takeSupplementPreview(ctx: SyncContext, id?: string | null) {
  const candidate = previews.get(ctx);
  if (!candidate || candidate.id !== id) throw stale();
  previews.delete(ctx);
  return candidate;
}

/** Check the selected account and remote instance before acquiring a lease
 * or writing the compatibility descriptor to a newly selected destination. */
export async function assertSupplementTarget(
  ctx: SyncContext, config: RuntimeCloudStorageConfig, cloud: CloudStorage, deviceId: string,
  preview: ReturnType<typeof takeSupplementPreview>,
) {
  if (preview.target !== target(ctx, config, cloud, deviceId)
      || preview.plan.instance !== await readRemoteInstanceId(cloud)) throw stale();
}

export async function previewMissingRecords(
  ctx: SyncContext, config: RuntimeCloudStorageConfig, signal: AbortSignal,
) {
  assertNotInMaintenance(ctx);
  previews.delete(ctx);
  const governance = syncGovernance(ctx);
  const permit = governance.syncCommandPorts().limiter.tryAcquire();
  if (!permit) throw new CommandError('另一个数据治理任务正在进行中，请稍后再试。');
  try {
    await governance.hydrateCloudConfig(config);
    const deviceId = await ctx.paths.deviceId();
    validateSyncRegistryDrift(ctx.storage);
    const local = collectLocalManifest(ctx.storage, deviceId, false).manifest;
    const cloud = await ctx.syncProvider.createStorage(config);
    const codec = await createPayloadCodec(ctx.secrets.backup, config.encryptionPassword);
    try {
      const checked = await plan(ctx, cloud, local, { deviceId, codec, isCancelled: () => signal.aborted });
      if (signal.aborted) throw new Error('同步已取消');
      const id = checked.rows.size ? globalThis.crypto.randomUUID() : null;
      if (id) previews.set(ctx, { id, target: target(ctx, config, cloud, deviceId), plan: checked });
      return { preview_id: id, ...checked.summary };
    } finally { codec.dispose(); }
  } catch (error) {
    throw new CommandError(message(error));
  } finally { permit.release(); }
}

export async function confirmedMissingRecords(
  ctx: SyncContext, cloud: CloudStorage, local: SyncManifest,
  options: ScanOptions, preview: ReturnType<typeof takeSupplementPreview>,
) {
  options.assertLeaseHealthy?.();
  const before = preview.plan;
  const after = await plan(ctx, cloud, local, options);
  if (before.instance !== after.instance || before.keys.length !== after.keys.length
      || before.keys.some((k, i) => k !== after.keys[i]) || before.rows.size !== after.rows.size) throw stale();
  for (const [identity, row] of after.rows) {
    const prior = before.rows.get(identity);
    if (!prior || !dbJsonEquals(prior.data, row.data)) throw stale();
  }
  options.assertLeaseHealthy?.();
  return [...after.rows.values()];
}

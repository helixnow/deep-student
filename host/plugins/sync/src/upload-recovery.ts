import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import { createWebCrypto } from '../../../platform/crypto/web.ts';
import { timingSafeEqual } from '../../../platform/crypto/encoding.ts';
import type { StorageService } from '../../../platform/storage/api.ts';
import { decodeUtf8Strict } from '../../../platform/util/index.ts';
import { encodeUtf8 } from '../../../platform/util/portable.ts';
import { isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import type { CloudStorage } from '../../sync-providers/api.ts';
import { persistHlcFloorAcrossDatabases } from '../repository/apply-record.ts';
import { markUploadedChanges, prepareUpsertPublication } from '../repository/sync-pass.ts';
import { uploadLogKey, uploadReceiptStore } from '../repository/upload-receipts.ts';
import { listAllChangeKeys, maxCloudSeqForDevice, parseChangeKey, pathIdMatchesDevice } from './change-keys.ts';
import { recordDeletionState, serializeSyncChange, type EngineChange } from './change-payload.ts';
import { parseChangesPayload } from './download-payload.ts';
import { ensureRemoteInstanceId } from './manifest-upload.ts';
import { readRemoteInstanceId } from './change-availability.ts';
import { readDeviceManifests } from './remote-manifest.ts';
import { validateRemoteFormat } from './remote-format.ts';
import type { SyncPassOptions } from './record-progress.ts';
import { timestampValueToLwwString } from './lww.ts';

export { hasUploadReceipts } from '../repository/upload-receipts.ts';

/** Keep the original shard identity and clock inputs, never record bodies.
 * Source digests include the database, journal ID and pre-lift row data. */
export interface UploadIntent {
  instance: string;
  key: string;
  source: string[];
  digest: string;
  size: number;
  /** Both the original PUT and its conditional empty replacement can lose their response. */
  empty?: { digest: string; size: number };
  initialFloorMs: number;
  /** Preserve the exact input clocks when rebuilding a rejected PUT. */
  insertFloors?: number[];
  /** Only matching journal entries can reuse the pre-upload insert floor. */
  nextInserts?: { floorMs: number; source: string[] };
  wallClockMs: number;
  nextFloorMs: number;
}

export interface UploadRecovery {
  receipts: ReturnType<typeof uploadReceiptStore>;
  instanceId?: string;
  retry?: { intent: UploadIntent; raw: string; close: () => Promise<void> };
  pendingInserts?: Set<EngineChange>;
  insertFloors: Map<string, number>;
  reviewUpdatedAt: Map<string, DbJson>;
}

export const sourceDigest = (row: EngineChange) => sha256HexSync(serializeSyncChange(row));
export const payloadDigest = (bytes: Uint8Array) => createWebCrypto().sha256Hex(bytes);

/** The first durable intent of a pass covers all later shards. Looking
 * ahead only one shard loses the third shard's source clocks on restart. */
function capturePendingInserts(recovery: UploadRecovery, rows: readonly EngineChange[]) {
  recovery.pendingInserts = new Set(rows.filter(row => row.operation === 'Insert' && row.change_log_id != null
    && isJsonObject(row.data) && row.data.updated_at != null && recordDeletionState(row) === 'active'));
}

/** A receipt describes a whole shard, not a page of today's queue. Match
 * each occurrence once, in the original order, before batching new work.
 * Run this after download filtering, including when it removed every row. */
export async function planUploadBatches(
  rows: readonly EngineChange[], recovery?: UploadRecovery,
  split: (fresh: readonly EngineChange[]) => readonly (readonly EngineChange[])[] = fresh => [fresh],
) {
  const retry = recovery?.retry;
  let fresh = rows;
  const batches: (readonly EngineChange[])[] = [];
  if (retry) {
    const candidates = new Map<string, number[]>();
    for (let i = rows.length - 1; i >= 0; i--) {
      const id = sourceDigest(rows[i]!);
      const indices = candidates.get(id) ?? [];
      indices.push(i);
      candidates.set(id, indices);
    }
    const selected = new Set<number>();
    for (const id of retry.intent.source) {
      const index = candidates.get(id)?.pop();
      if (index === undefined) break;
      selected.add(index);
    }
    if (retry.intent.empty || selected.size !== retry.intent.source.length) {
      await retry.close();
    } else {
      batches.push(Array.from(selected, index => rows[index]!));
      fresh = rows.filter((_, index) => !selected.has(index));
    }
  }
  if (fresh.length) batches.push(...split(fresh));
  if (recovery && batches.length > 1) capturePendingInserts(recovery, fresh);
  return batches;
}

export function takePendingInserts(recovery: UploadRecovery, floorMs: number) {
  if (!recovery.pendingInserts) return;
  const source = Array.from(recovery.pendingInserts, sourceDigest).filter(id => !recovery.insertFloors.has(id));
  recovery.pendingInserts = undefined;
  return source.length ? { floorMs, source } : undefined;
}

export function rememberNextInserts(recovery: UploadRecovery, intent: UploadIntent) {
  const next = intent.nextInserts;
  if (next) for (const id of next.source) recovery.insertFloors.set(id, next.floorMs);
}

export function cannotResume(detail: string): never {
  throw new Error(`[E_SYNC_UPLOAD_UNCONFIRMED] ${detail}。已停止上传。请检查原云目录和网络后重试，若分片已丢失请先保留各端备份并恢复云端原件。`);
}

function readIntent(raw: string, device: string) {
  let intent: UploadIntent;
  try { intent = JSON.parse(raw); }
  catch { cannotResume('无法读取本机待确认的分片记录'); }
  const validFloor = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= intent.initialFloorMs;
  const digests = (ids: string[]) => Array.isArray(ids) && ids.length > 0 && ids.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id));
  const parsed = typeof intent?.key === 'string' ? parseChangeKey(intent.key) : null;
  if (!parsed || parsed.kind === 'legacy' || !pathIdMatchesDevice(parsed.deviceId, device)
    || !Number.isSafeInteger(intent.size) || intent.size < 1 || !/^[a-f0-9]{64}$/.test(intent.digest)
    || (intent.empty !== undefined && (!intent.empty || !Number.isSafeInteger(intent.empty.size)
      || intent.empty.size < 1 || !/^[a-f0-9]{64}$/.test(intent.empty.digest)))
    || !digests(intent.source)
    || (intent.insertFloors !== undefined && (!Array.isArray(intent.insertFloors)
      || intent.insertFloors.length !== intent.source.length || !intent.insertFloors.every(validFloor)))
    || (intent.nextInserts !== undefined && (!intent.nextInserts || !validFloor(intent.nextInserts.floorMs)
      || !digests(intent.nextInserts.source)))
    || ![intent.nextFloorMs, intent.initialFloorMs, intent.wallClockMs].every(Number.isSafeInteger)) {
    cannotResume('本机待确认的分片记录不完整');
  }
  return { intent, seq: parsed.seq, raw };
}

function checkedIntents(receipts: UploadRecovery['receipts'], device: string, instance: string | null) {
  const saved = receipts.saved.map(row => readIntent(row.object_key, device));
  if (saved.length && (!instance || saved.some(({ intent }) => intent.instance !== sha256HexSync(instance)))) {
    cannotResume('待确认的分片属于另一个云目录');
  }
  return saved;
}

/** A failed first PUT deliberately does not count as upload progress. Its
 * journal must still be protected from a download into another account. */
export function assertUploadReceiptTarget(local: StorageService, deviceId: string, instanceId: string | null): void {
  checkedIntents(uploadReceiptStore(local, deviceId), deviceId, instanceId);
}

function reviewRevision(row: EngineChange): string | undefined {
  if (!isJsonObject(row.data)) return;
  const state = row.table_name === 'fsrs_card_states' ? row.record_id
    : row.table_name === 'fsrs_review_logs' ? row.data.card_state_id : undefined;
  if (typeof state !== 'string' || row.data.updated_at == null) return;
  const stamp = timestampValueToLwwString(row.data.updated_at);
  if (stamp !== null) return JSON.stringify([state, stamp]);
}

function publicationKey(row: EngineChange) {
  return JSON.stringify([uploadLogKey(row), row.table_name, row.record_id, row.operation]);
}

/** Pending INSERTs and UPDATEs are enriched from today's live row. If a
 * later journal entry carries that exact body, it owns the new edit. Never
 * drop an in-place edit with no replacement, a field delta or a deletion. */
function replacedPublications(rows: EngineChange[], publishedKeys: Set<string>) {
  const replaced = new Set<EngineChange>();
  if (!rows.some(row => publishedKeys.has(publicationKey(row)))) return replaced;
  const newest = new Map<string, bigint>();
  const candidates = new Map<EngineChange, string>();
  for (const row of rows) {
    if (row.change_log_id == null || !isJsonObject(row.data) || recordDeletionState(row) !== 'active') continue;
    const key = sourceDigest({ ...row, operation: 'Update', change_log_id: null, changed_at: '' });
    const id = BigInt(row.change_log_id);
    if (id > (newest.get(key) ?? 0n)) newest.set(key, id);
    if (publishedKeys.has(publicationKey(row))) candidates.set(row, key);
  }
  for (const [row, key] of candidates) {
    if (BigInt(row.change_log_id!) < newest.get(key)!) replaced.add(row);
  }
  return replaced;
}

/** S3-compatible services and WebDAV proxies can silently ignore If-None-Match.
 * Require a successful create, a rejected overwrite and the untouched bytes
 * on a disposable key in the same directory. Never fall back to a plain PUT. */
async function verifyCreateOnly(storage: CloudStorage, key: string) {
  const unsafe = () => cannotResume('云端无法保证仅在对象不存在时写入。请先分别备份各端，再在原目录启用条件写入后重试，或使用独立数据空间迁移');
  if (!storage.supportsConditionalPut() && !['webdav', 's3'].includes(storage.providerName().toLowerCase())) unsafe();
  const probe = key + '.tmp-' + globalThis.crypto.randomUUID();
  const marker = encodeUtf8(globalThis.crypto.randomUUID());
  if (!await storage.putIfAbsent(probe, marker)) unsafe();
  try {
    if (await storage.putIfAbsent(probe, encodeUtf8(globalThis.crypto.randomUUID()))) unsafe();
    const bytes = await storage.getBounded(probe, marker.byteLength);
    if (!bytes || !timingSafeEqual(bytes, marker)) unsafe();
  } finally { await storage.delete(probe); }
}

async function checkInstance(storage: CloudStorage, instance: string) {
  if (await readRemoteInstanceId(storage) !== instance) cannotResume('原云目录已更换或丢失');
}

async function writeAndVerify(storage: CloudStorage, key: string, bytes: Uint8Array, exactReplay = false) {
  if (exactReplay) await storage.put(key, bytes);
  else if (!await storage.putIfAbsent(key, bytes)) cannotResume('原分片已存在，等待云端恢复可读');
  const remote = await storage.getBounded(key, bytes.byteLength);
  if (!remote || !timingSafeEqual(remote, bytes)) cannotResume('无法确认分片已写入');
}

/** A missing LIST, GET and STAT can still hide a committed PUT. */
export async function retryOriginalShard(
  storage: CloudStorage, instance: string, key: string, bytes: Uint8Array, identical: boolean, beforePut: () => void,
) {
  const exactFtpReplay = identical && storage.providerName().toLowerCase() === 'ftp' && !storage.supportsConditionalPut();
  if (!exactFtpReplay) await verifyCreateOnly(storage, key);
  await checkInstance(storage, instance);
  beforePut();
  await writeAndVerify(storage, key, bytes, exactFtpReplay);
  await checkInstance(storage, instance);
}

/** The original bodies may have been edited, deleted or superseded by a pull.
 * Close an unused sequence with a normal zero-row payload. No journal entry
 * is acknowledged here. The current candidates get a new sequence as usual. */
async function closeUnusedSequence(
  storage: CloudStorage, options: SyncPassOptions, recovery: UploadRecovery,
  instance: string, intent: UploadIntent, raw: string,
) {
  const parsed = parseChangeKey(intent.key);
  if (!parsed || parsed.kind === 'legacy') cannotResume('待确认的分片序号无效');
  const { deviceId } = options;
  const { seq } = parsed;
  const state = options.openState();
  const observed = (cursors: Record<string, number | bigint>) => Object.entries(cursors)
    .some(([id, value]) => pathIdMatchesDevice(id, deviceId) && BigInt(value) >= seq);
  const format = await validateRemoteFormat(storage, false, options);
  if (parsed.kind === 'v4Shard' && format.min_reader_version < 4) cannotResume('原云目录不再要求 v4 读取器');
  const manifests = await readDeviceManifests(storage, { ...options, preserveAliases: true });
  if (observed(format.checkpoint?.shard_cursors ?? {}) || [...manifests.values()].some(m => observed(m.cursors)
    || (pathIdMatchesDevice(m.device_id, deviceId) && BigInt(m.published_max_seq) >= seq))) {
    cannotResume('云端已有设备引用该分片');
  }
  const checkTarget = async () => {
    await checkInstance(storage, instance);
    options.assertLeaseHealthy?.();
  };
  await checkTarget();
  await verifyCreateOnly(storage, intent.key);
  const v4 = parsed.kind === 'v4Shard';
  const json = stringifyJsonLossless({
    changes: [], total_count: 0, device_id: deviceId, format_version: v4 ? 4 : 3,
    source_seq: seq, source_device_id: deviceId, operation_id: v4 ? parsed.operationId : null,
  });
  const compressed = await options.compression.zstdEncode(encodeUtf8(json), 0);
  const digest = await payloadDigest(compressed);
  const bytes = await options.codec.encode(compressed);
  if (intent.empty && intent.empty.digest !== digest) cannotResume('无法重建空分片');
  const amended = JSON.stringify({ ...intent, empty: { digest, size: bytes.byteLength } });
  if (state.nextUploadSeq(instance, deviceId, await maxCloudSeqForDevice(storage, deviceId)) !== seq) {
    cannotResume('待确认的序号不再是下一个上传序号');
  }
  await checkTarget();
  if (!recovery.receipts.amend(raw, amended)) cannotResume('无法记录待核实的空分片');
  await writeAndVerify(storage, intent.key, bytes);
  await checkTarget();
  state.markPublishedSeq(instance, deviceId, seq);
  recovery.receipts.verified(amended, []);
  rememberNextInserts(recovery, intent);
  recovery.retry = undefined;
}

/** Confirm interrupted publications before applying peer edits. Leaving a
 * fully published change in the local outbox would manufacture a conflict. */
export async function resumeRecordUpload(
  storage: CloudStorage, rows: readonly EngineChange[], options: SyncPassOptions & { uploadOnly?: boolean },
  observe?: (latestReceipt: bigint) => Promise<bigint>,
) {
  const { deviceId, localStorage: local } = options;
  const receipts = uploadReceiptStore(local, deviceId);
  const recovery: UploadRecovery = { receipts, insertFloors: new Map(), reviewUpdatedAt: new Map() };
  if (!receipts.saved.length) return { recovery, rows };

  const instance = await readRemoteInstanceId(storage);
  const saved = checkedIntents(receipts, deviceId, instance);
  // A pull can verify the observed prefix even when the final PUT failed.
  const through = await observe?.(saved.reduce((last, { seq }) => seq > last ? seq : last, 0n));
  const covered = through === undefined ? saved : saved.filter(({ seq }) => seq <= through);
  if (!covered.length) return { recovery, rows };
  if (!instance) cannotResume('无法识别原云目录');
  recovery.instanceId = await ensureRemoteInstanceId(storage, options, options.openState, instance);
  const state = options.openState();
  const keys = new Map<bigint, string>();
  for (const key of await listAllChangeKeys(storage)) {
    const parsed = parseChangeKey(key);
    if (!parsed || parsed.kind === 'legacy' || !pathIdMatchesDevice(parsed.deviceId, deviceId)) continue;
    if (keys.has(parsed.seq)) cannotResume('云端存在同一序号的多份分片');
    keys.set(parsed.seq, key);
  }
  const confirmed = new Set<string>();
  const publishedKeys = new Set<string>();
  const reviewClocks = new Map<string, DbJson>();
  for (const { intent, seq, raw } of covered) {
    options.assertLeaseHealthy?.();
    const remote = await storage.getBounded(intent.key, Math.max(intent.size, intent.empty?.size ?? 0));
    if (!observe && remote === null && !keys.has(seq) && state.publishedMaxSeq(instance, deviceId) < seq
      && !recovery.retry && await storage.stat(intent.key) === null) {
      // There can only be one interrupted PUT at the tail. It must be
      // reconstructed under its original key, never rebased onto a new HLC.
      recovery.retry = { intent, raw, close: () => closeUnusedSequence(storage, options, recovery, instance, intent, raw) };
      continue;
    }
    if (!remote || keys.get(seq) !== intent.key) cannotResume('无法核实原分片的位置');
    const compressed = await options.codec.decode(remote);
    const digest = await payloadDigest(compressed);
    const empty = digest === intent.empty?.digest;
    if (!empty && digest !== intent.digest) cannotResume('云端分片与上次上传的内容不同');
    const json = await options.compression.zstdDecode(compressed);
    const payload = parseChangesPayload(parseJsonLossless(decodeUtf8Strict(json)));
    if (payload.source_seq !== seq || payload.source_device_id !== deviceId || payload.changes.length !== (empty ? 0 : intent.source.length)) {
      cannotResume('云端分片与本机记录不一致');
    }
    options.assertLeaseHealthy?.();
    state.markPublishedSeq(instance, deviceId, seq);
    // Only an unmodified, fully recovered source can prove earlier resource writes.
    // A clock lift or an empty replacement is insufficient for this shortcut.
    const exactSources = options.uploadOnly && saved.length === 1 && !empty && !intent.nextInserts
      && payload.device_id === deviceId && payload.changes.some(row => row.table_name === 'resources')
      && payload.changes.every((row, index) => row.database_name === 'vfs' && row.change_log_id != null
        && sourceDigest(row) === intent.source[index])
      && new Set(payload.changes.map(uploadLogKey)).size === payload.changes.length;
    // Keep the original receipts until the whole batch is covered. Earlier
    // shards carry clock inputs needed to replay the tail after a restart.
    if (covered.length === saved.length) receipts.verified(raw, payload.changes, exactSources);
    rememberNextInserts(recovery, intent);
    if (empty) continue;
    const names = [...new Set(payload.changes.map(row => row.database_name ?? 'vfs'))];
    persistHlcFloorAcrossDatabases(local, intent.nextFloorMs, names);
    await prepareUpsertPublication(local, payload.changes, deviceId, seq)?.();
    for (const id of intent.source) confirmed.add(id);
    payload.changes.forEach((row, index) => {
      if (row.change_log_id != null) publishedKeys.add(publicationKey(row));
      if (reviewRevision(row) && isJsonObject(row.data)) reviewClocks.set(intent.source[index]!, row.data.updated_at!);
    });
  }
  const outstanding: EngineChange[] = [];
  const published: EngineChange[] = [];
  for (const row of rows) {
    const id = sourceDigest(row);
    (confirmed.has(id) ? published : outstanding).push(row);
    const revision = reviewRevision(row);
    if (revision && reviewClocks.has(id)) recovery.reviewUpdatedAt.set(revision, reviewClocks.get(id)!);
  }
  const replaced = replacedPublications(outstanding, publishedKeys);
  for (const row of replaced) published.push(row);
  const pending = outstanding.filter(row => !replaced.has(row));
  // Upload-only passes mark the original pending batch together with the
  // manifest. A verified shard alone must not retire its journal on retry.
  options.assertLeaseHealthy?.();
  if (options.uploadOnly) return { recovery, rows: pending };
  // Enrichment may emit several candidates for a single journal entry.
  const remaining = new Set(pending.map(uploadLogKey));
  const complete = published.filter(row => row.change_log_id != null && !remaining.has(uploadLogKey(row)));
  if (complete.length) markUploadedChanges(local, complete, false, options.logger);
  return { recovery, rows: pending };
}

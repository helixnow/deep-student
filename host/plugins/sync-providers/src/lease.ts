/**
 * Cloud lease core shared by `sync_lease.rs` and `backup_lease.rs`.
 *
 * `CloudStorage` is dumb storage without conditional PUT / compare-and-swap, so a
 * lease cannot safely overwrite one fixed key: two devices could each read back
 * their own value and both believe they hold the lock. Both Rust modules use the
 * Joplin-style independent contender protocol implemented here:
 *
 * 1. reclaim expired contenders and reject immediately when an active one exists;
 * 2. write this operation's pending contender (`activation_committed = false`);
 * 3. respect any committed holder, then elect a pending winner by `(created_at, operation_id)`;
 * 4. promote the winner and verify no other contender has committed.
 *
 * Lease namespaces are deliberately isolated: separate prefix, target, format
 * version and stable error code. Truncated listings, unreadable leases and
 * corrupted leases inside their fallback window all fail closed.
 */

import { nowEpochNanos, parseRfc3339, toRfc3339 } from '../../../platform/time/index.ts';
import { rustTrim } from '../../../platform/util/portable.ts';
import type { CloudStorage, FileInfo } from '../api.ts';
import { CloudStorageError } from './errors.ts';
import { defaultLogSink } from './logging.ts';
import { decodeBool, decodeOption, decodeString, decodeStruct, decodeU32, fromSlice } from './serde_struct.ts';
import { millisecondsToNanos } from './time.ts';
import { randomUuid } from './random.ts';
import { utf8Encode } from './bytes.ts';

/** Wire shape shared by both lease records (serde `snake_case`). */
export interface LeaseRecord {
  format_version: number;
  target: string;
  holder_device_id: string;
  operation_id: string;
  created_at: string;
  expires_at: string;
  activation_committed: boolean;
  /** Optional OS process ID of the desktop holder for safe cross-process liveness checks. */
  holder_pid?: number;
}

/** A lease observed while scanning, plus the provider fallback expiry. */
export interface ActiveLease {
  key: string;
  /** `null` when the object exists but is not a structurally valid lease. */
  lease: LeaseRecord | null;
  /** `last_modified + ttl`, epoch nanoseconds (Rust DateTime precision). */
  fallbackExpiresAt: bigint;
}

/** Everything that differs between the sync and backup lease namespaces. */
export interface LeaseSpec {
  /** Rust derive struct name, used in serde's top-level type/sequence errors. */
  serdeName: string;
  /** Object prefix; keys are `keyFor(operationId)`. */
  prefix: string;
  /** Rust tracing target prefix, for example `[sync-lease]`. */
  logPrefix: string;
  target: string;
  formatVersion: number;
  keyFor(operationId: string): string;
  messages: LeaseMessages;
  /** Builds the stable "held" error, optionally specialised for the local device. */
  heldError(active: ActiveLease, localDeviceId: string): CloudStorageError;
}

export interface LeaseMessages {
  missingDeviceId: string;
  ttlOverflow: string;
  ttlMustBePositive: string;
  serializeFailed(detail: string): string;
  writeFailed(detail: string): string;
  verifyReadFailed(detail: string): string;
  writeInvisible: string;
  verifyParseFailed(detail: string): string;
  changedDuringWrite: string;
  recycleReadFailed(detail: string): string;
  recycleDeleteFailed(detail: string): string;
  listFailed(detail: string): string;
  listTruncated: string;
  readLeaseFailed(key: string, detail: string): string;
  releaseReadFailed(detail: string): string;
  releaseParseFailed(detail: string): string;
  releaseOwnershipChanged: string;
  renewReadFailed(detail: string): string;
  renewMissing: string;
  renewParseFailed(detail: string): string;
  renewOwnershipChanged: string;
  contenderInvisible: string;
  commitUnconfirmed: string;
}

/** Liveness verdict for a same-device lease not owned by this in-process guard set. */
export type LeaseHolderLiveness = 'alive' | 'dead' | 'unknown';

/** Portable liveness probe used before reclaiming a non-expired same-device lease. */
export interface LeaseLivenessHook {
  /** Current process PID on desktop runtimes, or `null` on mobile/non-Node runtimes. */
  currentPid?(): number | null;
  /**
   * Determine whether a same-device lease held outside this process is still live:
   * - `'alive'`: live process holds it -> fail closed, wait for TTL;
   * - `'dead'`: proven dead (e.g. holder PID exited / ESRCH, dead lockfile) -> safe to reclaim;
   * - `'unknown'`: cannot prove dead (e.g. mobile runtime, missing PID) -> fail closed, wait for TTL.
   */
  checkHolderLiveness(lease: LeaseRecord): LeaseHolderLiveness | Promise<LeaseHolderLiveness>;
}

interface RuntimeProcessLike {
  pid?: unknown;
  kill?: (pid: number, signal: number) => boolean;
}

function runtimeProcess(): RuntimeProcessLike | null {
  const candidate = Reflect.get(globalThis, 'process');
  if (candidate === null || typeof candidate !== 'object') return null;
  return candidate as RuntimeProcessLike;
}

/** Portable PID liveness probe (zero Node imports; returns `'unknown'` on non-Node mobile). */
export function probeLocalProcessLiveness(pid: number): LeaseHolderLiveness {
  if (!Number.isInteger(pid) || pid <= 0) return 'unknown';
  const proc = runtimeProcess();
  if (proc === null || typeof proc.kill !== 'function') return 'unknown';
  try {
    proc.kill(pid, 0);
    return 'alive';
  } catch (error) {
    const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    if (code === 'ESRCH') return 'dead';
    if (code === 'EPERM') return 'alive';
    return 'unknown';
  }
}

export const DEFAULT_LEASE_LIVENESS_HOOK: LeaseLivenessHook = {
  currentPid(): number | null {
    const proc = runtimeProcess();
    if (proc !== null && typeof proc.pid === 'number' && Number.isInteger(proc.pid) && proc.pid > 0) {
      return proc.pid;
    }
    return null;
  },
  checkHolderLiveness(lease: LeaseRecord): LeaseHolderLiveness {
    if (lease.holder_pid === undefined || !Number.isInteger(lease.holder_pid) || lease.holder_pid <= 0) {
      return 'unknown';
    }
    return probeLocalProcessLiveness(lease.holder_pid);
  },
};

let activeLeaseLivenessHook: LeaseLivenessHook = DEFAULT_LEASE_LIVENESS_HOOK;

/** Override the default lease liveness hook (pass `null` to restore runtime default). */
export function setLeaseLivenessHook(hook: LeaseLivenessHook | null): void {
  activeLeaseLivenessHook = hook ?? DEFAULT_LEASE_LIVENESS_HOOK;
}

export function getLeaseLivenessHook(): LeaseLivenessHook {
  return activeLeaseLivenessHook;
}

/** Options controlling lease acquisition behavior. */
export interface AcquireLeaseOptions {
  /**
   * Reclaim residual/stranded leases held by this same device when no active
   * in-process `LeaseGuard` owns that `operation_id` AND liveness proves the
   * holder process is dead (or the operation was orphaned by this process).
   * Never kills a non-expired lease held by a live peer process or unknown holder.
   */
  reclaimSelfResidual?: boolean;
  /** Optional portable liveness hook override for cross-process / mobile lease safety. */
  liveness?: LeaseLivenessHook | null;
  /** Optional explicit holder PID to embed in newly acquired leases. */
  holderPid?: number | null;
}

const MAX_CHRONO_DURATION_MS = Number(9_223_372_036_854_775n);
const MIN_HEARTBEAT_INTERVAL_MS = 250;

/** Live operation IDs currently held by an unreleased `LeaseGuard` in this process. */
const activeInProcessOperations = new Set<string>();
/** Operation IDs whose cleanup/release failed (e.g. 503/offline) and must be reclaimed on retry. */
const orphanedLocalOperations = new Set<string>();
/**
 * Tracks ONLY genuine `storage.get(key)` transport failures thrown by
 * `releaseOwnedCandidate` so that `LeaseGuard.release()` and `acquireLease`
 * cleanup can distinguish a transient GET 503 (safe to attempt a direct DELETE)
 * from JSON corruption (`releaseParseFailed`) or ownership mismatch (`Conflict`),
 * both of which must fail closed.
 */
const releaseReadFailedErrors = new WeakSet<Error>();

function isSelfDevice(lease: LeaseRecord | null, localDeviceId: string): boolean {
  const local = rustTrim(localDeviceId);
  return local !== '' && lease !== null && rustTrim(lease.holder_device_id) === local;
}

/** uuid 1.20.0 parser.rs::try_parse: wrappers contain a hyphenated UUID only. */
export function isUuid(value: string): boolean {
  if (value.length === 32) return /^[0-9a-fA-F]{32}$/.test(value);
  let text = value;
  if (value.length === 38 && value.startsWith('{') && value.endsWith('}')) {
    text = value.slice(1, -1);
  } else if (value.length === 45 && value.startsWith('urn:uuid:')) {
    text = value.slice('urn:uuid:'.length);
  } else if (value.length !== 36) {
    return false;
  }
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(text);
}

function validateTtl(spec: LeaseSpec, ttlMs: number): void {
  if (!Number.isFinite(ttlMs) || ttlMs > MAX_CHRONO_DURATION_MS) {
    throw new CloudStorageError('Validation', spec.messages.ttlOverflow);
  }
  if (ttlMs <= 0) {
    throw new CloudStorageError('Validation', spec.messages.ttlMustBePositive);
  }
}

/** `Lease::new`; the operation ID is a fresh v4 UUID. */
export function createLeaseRecord(
  spec: LeaseSpec,
  holderDeviceId: string,
  ttlMs: number,
  nowNanos: bigint,
  holderPid?: number | null,
): LeaseRecord {
  if (rustTrim(holderDeviceId) === '') {
    throw new CloudStorageError('Validation', spec.messages.missingDeviceId);
  }
  validateTtl(spec, ttlMs);
  const resolvedPid = holderPid === undefined
    ? (activeLeaseLivenessHook.currentPid?.() ?? null)
    : holderPid;
  const record: LeaseRecord = {
    format_version: spec.formatVersion,
    target: spec.target,
    holder_device_id: rustTrim(holderDeviceId),
    operation_id: randomUuid(),
    created_at: toRfc3339(nowNanos),
    expires_at: toRfc3339(nowNanos + millisecondsToNanos(ttlMs)),
    activation_committed: false,
  };
  if (resolvedPid !== null && Number.isInteger(resolvedPid) && resolvedPid > 0) {
    record.holder_pid = resolvedPid;
  }
  return record;
}

export function leaseKey(spec: LeaseSpec, operationId: string): string {
  return spec.keyFor(operationId);
}

/** sync_lease.rs:49-59 / backup_lease.rs:56-66: ordinary snake_case derive structs. */
function decodeLease(spec: LeaseSpec, data: Uint8Array): LeaseRecord {
  const decoded = fromSlice(data, de => decodeStruct(de, spec.serdeName, {
    format_version: { decode: decodeU32 },
    target: { decode: decodeString },
    holder_device_id: { decode: decodeString },
    operation_id: { decode: decodeString },
    created_at: { decode: decodeString },
    expires_at: { decode: decodeString },
    activation_committed: { decode: decodeBool, default: () => false },
    holder_pid: { decode: d => decodeOption(d, decodeU32), default: () => undefined },
  }));
  if (decoded.holder_pid === undefined) delete decoded.holder_pid;
  return decoded;
}

function tryDecodeLease(spec: LeaseSpec, data: Uint8Array): LeaseRecord | null {
  try {
    return decodeLease(spec, data);
  } catch {
    // Invalid JSON / missing fields is exactly what serde `.ok()` turns into None.
    return null;
  }
}

function structurallyValid(spec: LeaseSpec, lease: LeaseRecord): boolean {
  return lease.format_version === spec.formatVersion
    && lease.target === spec.target
    && rustTrim(lease.holder_device_id) !== ''
    && isUuid(lease.operation_id)
    && parseRfc3339(lease.created_at) !== null
    && parseRfc3339(lease.expires_at) !== null
    && (lease.holder_pid === undefined || (Number.isInteger(lease.holder_pid) && lease.holder_pid > 0));
}

function leaseCreatedAt(lease: LeaseRecord): bigint | null {
  return parseRfc3339(lease.created_at)?.epochNanos ?? null;
}

function leaseExpiresAt(lease: LeaseRecord): bigint | null {
  return parseRfc3339(lease.expires_at)?.epochNanos ?? null;
}

function sameLease(left: LeaseRecord, right: LeaseRecord): boolean {
  return left.format_version === right.format_version
    && left.target === right.target
    && left.holder_device_id === right.holder_device_id
    && left.operation_id === right.operation_id
    && left.created_at === right.created_at
    && left.expires_at === right.expires_at
    && left.activation_committed === right.activation_committed
    && (left.holder_pid ?? undefined) === (right.holder_pid ?? undefined);
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function putVerified(
  spec: LeaseSpec,
  storage: CloudStorage,
  key: string,
  lease: LeaseRecord,
): Promise<void> {
  let encoded: Uint8Array;
  try {
    encoded = utf8Encode(JSON.stringify(lease, null, 2));
  } catch (error) {
    throw new CloudStorageError('Unknown', spec.messages.serializeFailed(errorDetail(error)));
  }
  await storage.put(key, encoded).catch(error => {
    throw new CloudStorageError('Network', spec.messages.writeFailed(errorDetail(error)));
  });
  const verified = await storage.get(key).catch(error => {
    throw new CloudStorageError('Network', spec.messages.verifyReadFailed(errorDetail(error)));
  });
  if (verified === null) {
    throw new CloudStorageError('Network', spec.messages.writeInvisible);
  }
  let decoded: LeaseRecord;
  try {
    decoded = decodeLease(spec, verified);
  } catch (error) {
    throw new CloudStorageError('Network', spec.messages.verifyParseFailed(errorDetail(error)));
  }
  if (!sameLease(decoded, lease)) {
    throw new CloudStorageError('Conflict', spec.messages.changedDuringWrite);
  }
}

async function deleteIfUnchanged(
  spec: LeaseSpec,
  storage: CloudStorage,
  key: string,
  expected: Uint8Array,
): Promise<boolean> {
  const current = await storage.get(key).catch(error => {
    throw new CloudStorageError('Network', spec.messages.recycleReadFailed(errorDetail(error)));
  });
  if (current === null || !sameBytes(current, expected)) return false;
  await storage.delete(key).catch(error => {
    throw new CloudStorageError('Network', spec.messages.recycleDeleteFailed(errorDetail(error)));
  });
  return true;
}

function fallbackExpiry(file: FileInfo, ttlMs: number, nowNanos: bigint): bigint {
  const modified = parseRfc3339(file.lastModified)?.epochNanos;
  // Rust's FileInfo.last_modified is a DateTime and cannot be invalid. Treat an
  // unparsable provider timestamp as fresh (fail closed) instead of reclaiming.
  return (modified ?? nowNanos) + millisecondsToNanos(ttlMs);
}

/**
 * Lists active contenders and reclaims expired objects.
 *
 * A corrupted object has no trustworthy `expires_at`, so it degrades to
 * `last_modified + ttl`; inside that window it stays active (fail closed) and
 * outside it may be reclaimed, so the repository cannot stay locked forever.
 */
export async function scanActiveLeases(
  spec: LeaseSpec,
  storage: CloudStorage,
  ttlMs: number,
  nowNanos: bigint,
  reclaimContext?: { holderDeviceId: string; reclaimSelfResidual: boolean; liveness?: LeaseLivenessHook | null },
): Promise<ActiveLease[]> {
  if (!Number.isFinite(ttlMs) || ttlMs > MAX_CHRONO_DURATION_MS) {
    throw new CloudStorageError('Validation', spec.messages.ttlOverflow);
  }
  const listing = await storage.listOutcome(spec.prefix).catch(error => {
    throw new CloudStorageError('Network', spec.messages.listFailed(errorDetail(error)));
  });
  if (listing.truncated) {
    throw new CloudStorageError('Network', spec.messages.listTruncated);
  }

  const active: ActiveLease[] = [];
  for (const file of listing.files) {
    if (!file.key.startsWith(spec.prefix) || !file.key.endsWith('.json')) continue;
    const bytes = await storage.get(file.key).catch(error => {
      throw new CloudStorageError('Network', spec.messages.readLeaseFailed(file.key, errorDetail(error)));
    });
    // Released normally between LIST and GET.
    if (bytes === null) continue;
    const parsed = tryDecodeLease(spec, bytes);
    const lease = parsed !== null && structurallyValid(spec, parsed) ? parsed : null;
    const fallbackExpiresAt = fallbackExpiry(file, ttlMs, nowNanos);
    const expiresAt = lease === null ? fallbackExpiresAt : leaseExpiresAt(lease) ?? fallbackExpiresAt;
    const opId = lease?.operation_id ?? null;
    const isOrphanedSelf = opId !== null && orphanedLocalOperations.has(opId);
    let isSelfResidual = false;
    if (
      expiresAt > nowNanos
      && !isOrphanedSelf
      && reclaimContext !== undefined
      && reclaimContext.reclaimSelfResidual
      && isSelfDevice(lease, reclaimContext.holderDeviceId)
      && opId !== null
      && !activeInProcessOperations.has(opId)
      && lease !== null
    ) {
      const hook = reclaimContext.liveness === undefined
        ? activeLeaseLivenessHook
        : reclaimContext.liveness;
      if (hook !== null) {
        const liveness = await hook.checkHolderLiveness(lease);
        if (liveness === 'dead') {
          isSelfResidual = true;
        }
      }
    }
    if (expiresAt <= nowNanos || isOrphanedSelf || isSelfResidual) {
      if (isOrphanedSelf || isSelfResidual) {
        defaultLogSink().warn(
          `${spec.logPrefix} 回收本机残留同步租约: key=${file.key}, operation_id=${opId}, holder=${lease?.holder_device_id ?? ''}`,
        );
      }
      // Narrow the race with heartbeat renewal: only delete when the object still
      // matches exactly what was read.
      if (await deleteIfUnchanged(spec, storage, file.key, bytes)) {
        if (opId !== null) orphanedLocalOperations.delete(opId);
        continue;
      }
      // Content changed between GET and DELETE (a heartbeat renewal landed, or the
      // local clock is slow). We cannot prove the holder gave up: stay fail-closed.
    }
    active.push({ key: file.key, lease, fallbackExpiresAt });
  }
  active.sort((left, right) => compareContenders(left, right));
  return active;
}

function compareContenders(left: ActiveLease, right: ActiveLease): number {
  if (left.lease !== null && right.lease !== null) {
    const leftCreated = leaseCreatedAt(left.lease);
    const rightCreated = leaseCreatedAt(right.lease);
    if (leftCreated !== rightCreated) {
      if (leftCreated === null) return -1;
      if (rightCreated === null) return 1;
      return leftCreated < rightCreated ? -1 : 1;
    }
    return left.lease.operation_id < right.lease.operation_id ? -1
      : left.lease.operation_id > right.lease.operation_id ? 1 : 0;
  }
  // A fresh but corrupted lease must fail closed; a legal contender may not bypass it.
  if (left.lease === null && right.lease !== null) return -1;
  if (left.lease !== null && right.lease === null) return 1;
  return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
}

async function releaseOwnedCandidate(
  spec: LeaseSpec,
  storage: CloudStorage,
  key: string,
  operationId: string,
): Promise<boolean> {
  const bytes = await storage.get(key).catch(error => {
    const err = new CloudStorageError('Network', spec.messages.releaseReadFailed(errorDetail(error)));
    releaseReadFailedErrors.add(err);
    throw err;
  });
  if (bytes === null) return false;
  let lease: LeaseRecord;
  try {
    lease = decodeLease(spec, bytes);
  } catch (error) {
    throw new CloudStorageError('Network', spec.messages.releaseParseFailed(errorDetail(error)));
  }
  if (lease.operation_id !== operationId) {
    throw new CloudStorageError('Conflict', spec.messages.releaseOwnershipChanged);
  }
  await storage.delete(key).catch(error => {
    throw new CloudStorageError('Network', spec.messages.recycleDeleteFailed(errorDetail(error)));
  });
  return true;
}

async function renewOwnedCandidate(
  spec: LeaseSpec,
  storage: CloudStorage,
  key: string,
  operationId: string,
  ttlMs: number,
): Promise<bigint> {
  const bytes = await storage.get(key).catch(error => {
    throw new CloudStorageError('Network', spec.messages.renewReadFailed(errorDetail(error)));
  });
  if (bytes === null) {
    throw new CloudStorageError('Conflict', spec.messages.renewMissing);
  }
  let lease: LeaseRecord;
  try {
    lease = decodeLease(spec, bytes);
  } catch (error) {
    throw new CloudStorageError('Conflict', spec.messages.renewParseFailed(errorDetail(error)));
  }
  const now = nowEpochNanos();
  if (lease.operation_id !== operationId || !lease.activation_committed
    || (leaseExpiresAt(lease) ?? 0n) <= now) {
    throw new CloudStorageError('Conflict', spec.messages.renewOwnershipChanged);
  }
  validateTtl(spec, ttlMs);
  const expiresAt = now + millisecondsToNanos(ttlMs);
  lease.expires_at = toRfc3339(expiresAt);
  await putVerified(spec, storage, key, lease);
  return expiresAt;
}

/** Cancellable async heartbeat; `stop()` waits for any in-flight renewal. */
class LeaseHeartbeat {
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private wake: (() => void) | null = null;
  private readonly loss = new AbortController();
  private expiresAt: bigint;
  private readonly done: Promise<void>;

  private readonly intervalMs: number;
  private readonly renew: () => Promise<bigint>;
  private readonly logPrefix: string;

  constructor(
    intervalMs: number,
    expiresAt: bigint,
    renew: () => Promise<bigint>,
    logPrefix: string,
  ) {
    this.intervalMs = intervalMs;
    this.expiresAt = expiresAt;
    this.renew = renew;
    this.logPrefix = logPrefix;
    this.watchExpiry();
    this.done = this.run();
  }

  get lossSignal(): AbortSignal { return this.loss.signal; }

  private watchExpiry(): void {
    if (this.expiryTimer !== null) clearTimeout(this.expiryTimer);
    if (this.failure() !== null || this.stopped) return;
    const remainingNs = this.expiresAt - nowEpochNanos();
    const delay = Math.min(2_147_483_647, Math.max(1, Math.ceil(Number(remainingNs) / 1_000_000)));
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      this.watchExpiry();
    }, delay);
  }

  private lose(error: unknown): void {
    if (this.expiryTimer !== null) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    this.loss.abort(error);
  }

  private sleep(): Promise<void> {
    return new Promise(resolve => {
      this.wake = resolve;
      this.timer = setTimeout(() => {
        this.timer = null;
        this.wake = null;
        resolve();
      }, this.intervalMs);
    });
  }

  private async run(): Promise<void> {
    while (!this.stopped) {
      await this.sleep();
      if (this.stopped) break;
      try {
        const priorFailure = this.failure();
        if (priorFailure !== null) throw priorFailure;
        const expiresAt = await this.renew();
        const failure = this.failure();
        if (failure !== null) throw failure;
        this.expiresAt = expiresAt;
        this.watchExpiry();
      } catch (error) {
        this.lose(error ?? new CloudStorageError('Conflict', '租约续租失败'));
        defaultLogSink().error(
          `${this.logPrefix} 心跳续租失败: `
          + `${error instanceof Error ? error.message : String(error)}`,
        );
        break;
      }
    }
  }

  failure(): unknown {
    if (!this.lossSignal.aborted && nowEpochNanos() >= this.expiresAt) {
      this.lose(new CloudStorageError('Conflict', '租约已过期'));
    }
    return this.lossSignal.aborted ? this.lossSignal.reason : null;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.expiryTimer !== null) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    const wake = this.wake;
    this.wake = null;
    wake?.();
    await this.done;
  }
}

/**
 * Committed lease guard.
 *
 * Explicit `release()` waits for the delete. Without it, a stopped heartbeat lets
 * the TTL reclaim the object; JavaScript has no reliable async destructor, so
 * callers should release explicitly.
 */
export class LeaseGuard {
  private released = false;

  private readonly spec: LeaseSpec;
  private readonly storage: CloudStorage;
  readonly lease: LeaseRecord;
  readonly key: string;
  private readonly heartbeat: LeaseHeartbeat;

  constructor(
    spec: LeaseSpec,
    storage: CloudStorage,
    lease: LeaseRecord,
    key: string,
    heartbeat: LeaseHeartbeat,
  ) {
    this.spec = spec;
    this.storage = storage;
    this.lease = lease;
    this.key = key;
    this.heartbeat = heartbeat;
    activeInProcessOperations.add(lease.operation_id);
  }

  /** A renewal failure or elapsed deadline permanently invalidates this guard. */
  heartbeatFailure(): unknown {
    return this.released ? new CloudStorageError('Conflict', '租约已释放') : this.heartbeat.failure();
  }

  /** Aborts as soon as the heartbeat fails or its current deadline elapses. */
  get lossSignal(): AbortSignal { return this.heartbeat.lossSignal; }

  /** Deletes only the object whose operation ID matches this guard. */
  async release(): Promise<void> {
    if (this.released) return;
    await this.heartbeat.stop();
    activeInProcessOperations.delete(this.lease.operation_id);
    try {
      await releaseOwnedCandidate(this.spec, this.storage, this.key, this.lease.operation_id);
      orphanedLocalOperations.delete(this.lease.operation_id);
      this.released = true;
    } catch (error) {
      orphanedLocalOperations.add(this.lease.operation_id);
      // If read-before-delete failed transiently (e.g. 503 on GET) while DELETE can still
      // remove our unique UUID-keyed lease object, try direct delete before giving up.
      // IMPORTANT: only do this for genuine transport GET failures (tracked in
      // `releaseReadFailedErrors`).  JSON corruption (`releaseParseFailed`) and ownership
      // mismatch (`Conflict`) must fail closed — never blindly delete a corrupted lease.
      if (error instanceof Error && releaseReadFailedErrors.has(error)) {
        try {
          await this.storage.delete(this.key);
          orphanedLocalOperations.delete(this.lease.operation_id);
          this.released = true;
          return;
        } catch {
          // Still unreachable; keep in orphanedLocalOperations for immediate reclaim on recovery.
        }
      }
      throw error;
    }
  }
}

/** Acquires a lease with the contender protocol. */
export async function acquireLease(
  spec: LeaseSpec,
  storage: CloudStorage,
  holderDeviceId: string,
  ttlMs: number,
  options?: AcquireLeaseOptions,
): Promise<LeaseGuard> {
  validateTtl(spec, ttlMs);
  const reclaimContext = {
    holderDeviceId,
    reclaimSelfResidual: options?.reclaimSelfResidual === true,
    ...(options?.liveness === undefined ? {} : { liveness: options.liveness }),
  };
  let active = await scanActiveLeases(spec, storage, ttlMs, nowEpochNanos(), reclaimContext);
  const existing = active[0];
  if (existing !== undefined) throw spec.heldError(existing, holderDeviceId);

  const resolvedHolderPid = options?.holderPid !== undefined
    ? options.holderPid
    : (options?.liveness === null
      ? null
      : (options?.liveness?.currentPid?.() ?? activeLeaseLivenessHook.currentPid?.() ?? null));
  const lease = createLeaseRecord(spec, holderDeviceId, ttlMs, nowEpochNanos(), resolvedHolderPid);
  const key = leaseKey(spec, lease.operation_id);
  // A delayed PUT can arrive after a later contender has already entered the
  // critical section. Creation time only elects a winner among pending leases.
  // Neither a delayed pending write nor a stale commit may evict a live owner.
  const winnerForThisAttempt = (leases: ActiveLease[]) =>
    leases.find(other => other.lease?.activation_committed && other.lease.operation_id !== lease.operation_id)
      ?? leases[0];
  activeInProcessOperations.add(lease.operation_id);
  let contenderWriteStarted = false;
  try {
    contenderWriteStarted = true;
    await putVerified(spec, storage, key, lease);

    // Concurrent devices may all see an empty directory on the first scan; after
    // writing their contenders they elect one winner from the complete listing.
    active = await scanActiveLeases(spec, storage, ttlMs, nowEpochNanos(), reclaimContext);
    const winner = winnerForThisAttempt(active);
    if (winner === undefined) {
      throw new CloudStorageError('Network', spec.messages.contenderInvisible);
    }
    const winnerIsSelf = winner.lease !== null && winner.lease.operation_id === lease.operation_id;
    if (!winnerIsSelf) {
      throw spec.heldError(winner, holderDeviceId);
    }

    // Two-phase commit: only the deterministic winner may promote pending to committed.
    lease.activation_committed = true;
    await putVerified(spec, storage, key, lease);
    active = await scanActiveLeases(spec, storage, ttlMs, nowEpochNanos(), reclaimContext);
    const committed = winnerForThisAttempt(active);
    const committedIsSelf = committed !== undefined
      && committed.lease !== null
      && committed.lease.operation_id === lease.operation_id
      && committed.lease.activation_committed;
    if (!committedIsSelf) {
      throw committed === undefined
        ? new CloudStorageError('Conflict', spec.messages.commitUnconfirmed)
        : spec.heldError(committed, holderDeviceId);
    }

    const intervalMs = Math.max(ttlMs / 3, MIN_HEARTBEAT_INTERVAL_MS);
    const heartbeat = new LeaseHeartbeat(intervalMs, leaseExpiresAt(lease) ?? 0n, () => renewOwnedCandidate(
      spec,
      storage,
      key,
      lease.operation_id,
      ttlMs,
    ), spec.logPrefix);
    return new LeaseGuard(spec, storage, lease, key, heartbeat);
  } catch (error) {
    activeInProcessOperations.delete(lease.operation_id);
    if (contenderWriteStarted) {
      let cleaned = false;
      try {
        await releaseOwnedCandidate(spec, storage, key, lease.operation_id);
        cleaned = true;
      } catch (cleanupErr) {
        // Only attempt a direct DELETE when the read genuinely failed transiently (GET 503).
        // JSON corruption or Conflict must not cause a blind delete of an alien/corrupted lease.
        if (cleanupErr instanceof Error && releaseReadFailedErrors.has(cleanupErr)) {
          try {
            await storage.delete(key);
            cleaned = true;
          } catch {
            cleaned = false;
          }
        }
      }
      if (!cleaned) {
        orphanedLocalOperations.add(lease.operation_id);
      }
    }
    throw error;
  }
}

import { describe, expect, it } from 'vitest';
import type { FileInfo } from '../api.ts';
import {
  DEFAULT_SYNC_LEASE_TTL_MS,
  SYNC_LEASE_HELD_BY_SELF_ERROR_CODE,
  SYNC_TARGET_LEASE_PREFIX,
  acquireSyncTargetLeaseWithTtl,
} from '../src/sync_lease.ts';
import {
  createLeaseRecord,
  leaseKey,
  type LeaseLivenessHook,
} from '../src/lease.ts';
import { SYNC_LEASE_SPEC } from '../src/sync_lease.ts';
import {
  EXPECTED_GENERATION_ABSENT,
  VERIFIED_PUBLISH_CONFLICT_CODE,
  VERIFIED_PUBLISH_UNCONDITIONAL_WRITE_CODE,
  conditionalSpec,
  verifiedPublish,
  type ConditionalCasStorage,
} from '../src/verified_publish.ts';
import { CloudStorageError } from '../src/errors.ts';
import { chronoAutoSiUtc } from '../src/time.ts';
import { MemoryStorage } from './memory_storage.ts';

class CasMemoryStorage extends MemoryStorage implements ConditionalCasStorage {
  readonly etags = new Map<string, string>();
  ignoreIfMatch = false;
  weakEtagMode = false;
  ifMatchCalls: Array<{ key: string; expected: string }> = [];
  private seq = 0;

  constructor(name = 's3') {
    super(name);
  }

  override supportsConditionalPut(): boolean {
    return true;
  }

  private nextEtag(): string {
    this.seq += 1;
    return this.weakEtagMode ? `W/"gen-${this.seq}"` : `"gen-${this.seq}"`;
  }

  override async put(key: string, data: Uint8Array): Promise<void> {
    await super.put(key, data);
    this.etags.set(key, this.nextEtag());
  }

  override async delete(key: string): Promise<void> {
    await super.delete(key);
    this.etags.delete(key);
  }

  override async stat(key: string): Promise<FileInfo | null> {
    const base = await super.stat(key);
    if (base === null) return null;
    return { ...base, etag: this.etags.get(key) ?? null };
  }

  async putIfMatch(key: string, data: Uint8Array, expectedGeneration: string): Promise<boolean> {
    this.ifMatchCalls.push({ key, expected: expectedGeneration });
    if (this.ignoreIfMatch) {
      await this.put(key, data);
      return true;
    }
    const current = this.etags.get(key);
    if (!current || /^\s*w\//i.test(current) || /^\s*w\//i.test(expectedGeneration)) {
      return false;
    }
    const norm = (value: string) => value.trim().replace(/^"|"$/g, '');
    if (norm(current) !== norm(expectedGeneration)) {
      return false;
    }
    await this.put(key, data);
    return true;
  }
}

describe('PR-24-1: cross-process lease safety', () => {
  it('refuses to kill a live non-expired same-device lease held by an alive peer PID', async () => {
    const storage = new MemoryStorage('webdav');
    const deviceId = 'desktop-shared-device';
    const nowNs = BigInt(Date.now()) * 1_000_000n;

    // Simulate Process A holding a live, committed, non-expired lease (not in this process's activeInProcessOperations).
    const peerLease = createLeaseRecord(SYNC_LEASE_SPEC, deviceId, DEFAULT_SYNC_LEASE_TTL_MS, nowNs, process.pid);
    peerLease.activation_committed = true;
    const peerKey = leaseKey(SYNC_LEASE_SPEC, peerLease.operation_id);
    await storage.put(peerKey, Buffer.from(JSON.stringify(peerLease, null, 2)));

    // Process B attempts acquisition with reclaimSelfResidual: true.
    await expect(
      acquireSyncTargetLeaseWithTtl(storage, deviceId, DEFAULT_SYNC_LEASE_TTL_MS, {
        reclaimSelfResidual: true,
      }),
    ).rejects.toThrow(SYNC_LEASE_HELD_BY_SELF_ERROR_CODE);

    // Peer Process A's lease must remain completely untouched.
    expect(storage.files.has(peerKey)).toBe(true);
    expect(storage.deleted).not.toContain(peerKey);
  });

  it('reclaims a non-expired same-device residual lease when holder PID is proven dead', async () => {
    const storage = new MemoryStorage('webdav');
    const deviceId = 'desktop-crashed-device';
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    const deadPid = 999_991;

    const crashedLease = createLeaseRecord(SYNC_LEASE_SPEC, deviceId, DEFAULT_SYNC_LEASE_TTL_MS, nowNs, deadPid);
    crashedLease.activation_committed = true;
    const crashedKey = leaseKey(SYNC_LEASE_SPEC, crashedLease.operation_id);
    await storage.put(crashedKey, Buffer.from(JSON.stringify(crashedLease, null, 2)));

    const liveness: LeaseLivenessHook = {
      currentPid: () => process.pid,
      checkHolderLiveness: lease => (lease.holder_pid === deadPid ? 'dead' : 'alive'),
    };

    const guard = await acquireSyncTargetLeaseWithTtl(storage, deviceId, DEFAULT_SYNC_LEASE_TTL_MS, {
      reclaimSelfResidual: true,
      liveness,
    });
    try {
      expect(storage.files.has(crashedKey)).toBe(false);
      expect(storage.deleted).toContain(crashedKey);
      expect(guard.lease.activation_committed).toBe(true);
      expect(guard.lease.holder_pid).toBe(process.pid);
    } finally {
      await guard.release();
    }
  });

  it('respects TTL and refuses blind reclaim when liveness is unknown (mobile / missing PID)', async () => {
    const storage = new MemoryStorage('webdav');
    const deviceId = 'mobile-device-1';
    const nowNs = BigInt(Date.now()) * 1_000_000n;

    // Lease without holder_pid (mobile or legacy client).
    const mobileLease = createLeaseRecord(SYNC_LEASE_SPEC, deviceId, DEFAULT_SYNC_LEASE_TTL_MS, nowNs, null);
    mobileLease.activation_committed = true;
    const mobileKey = leaseKey(SYNC_LEASE_SPEC, mobileLease.operation_id);
    await storage.put(mobileKey, Buffer.from(JSON.stringify(mobileLease, null, 2)));

    const mobileLiveness: LeaseLivenessHook = {
      currentPid: () => null,
      checkHolderLiveness: () => 'unknown',
    };

    await expect(
      acquireSyncTargetLeaseWithTtl(storage, deviceId, DEFAULT_SYNC_LEASE_TTL_MS, {
        reclaimSelfResidual: true,
        liveness: mobileLiveness,
      }),
    ).rejects.toThrow(SYNC_LEASE_HELD_BY_SELF_ERROR_CODE);
    expect(storage.files.has(mobileKey)).toBe(true);
  });

  it('still reclaims an expired same-device lease regardless of holder PID liveness', async () => {
    const storage = new MemoryStorage('webdav');
    const deviceId = 'desktop-expired-device';
    const nowMs = Date.now();
    const expiredKey = `${SYNC_TARGET_LEASE_PREFIX}/00000000-0000-4000-8000-0000000000aa.json`;
    storage.putAt(expiredKey, Buffer.from(JSON.stringify({
      format_version: 1,
      target: 'data_governance',
      holder_device_id: deviceId,
      operation_id: '00000000-0000-4000-8000-0000000000aa',
      created_at: chronoAutoSiUtc(nowMs - 20 * 60 * 1000),
      expires_at: chronoAutoSiUtc(nowMs - 10 * 60 * 1000),
      activation_committed: true,
      holder_pid: process.pid,
    })), nowMs - 20 * 60 * 1000);

    const guard = await acquireSyncTargetLeaseWithTtl(storage, deviceId, DEFAULT_SYNC_LEASE_TTL_MS, {
      reclaimSelfResidual: true,
    });
    try {
      expect(storage.files.has(expiredKey)).toBe(false);
      expect(storage.files.has(guard.key)).toBe(true);
    } finally {
      await guard.release();
    }
  });
});

describe('PR-24-1: verifiedPublish conditional CAS', () => {
  it('succeeds with atomic If-Match on a CAS-capable provider when ETag matches and detects mismatch', async () => {
    const storage = new CasMemoryStorage('s3');
    await storage.put('dir/state.json', Buffer.from('v1'));
    const v1Etag = (await storage.stat('dir/state.json'))!.etag!;

    await verifiedPublish(
      storage,
      conditionalSpec('dir/state.json', 1024, v1Etag, 'KeepTmp'),
      Buffer.from('v2'),
    );
    expect(storage.text('dir/state.json')).toBe('v2');
    expect(storage.keys()).toEqual(['dir/state.json']);

    // Stale ETag must fail closed with Conflict and leave v2 intact.
    await expect(
      verifiedPublish(
        storage,
        conditionalSpec('dir/state.json', 1024, v1Etag, 'KeepTmp'),
        Buffer.from('v3-stale'),
      ),
    ).rejects.toMatchObject({
      message: expect.stringContaining(VERIFIED_PUBLISH_CONFLICT_CODE),
      value: { error_type: 'Conflict' },
    });
    expect(storage.text('dir/state.json')).toBe('v2');
    expect(storage.keys()).toEqual(['dir/state.json']);
  });

  it('supports create-if-absent via putIfAbsent and rejects when key already exists', async () => {
    const storage = new CasMemoryStorage('s3');
    await verifiedPublish(
      storage,
      conditionalSpec('dir/init.json', 1024, EXPECTED_GENERATION_ABSENT, 'KeepTmp'),
      Buffer.from('created'),
    );
    expect(storage.text('dir/init.json')).toBe('created');

    await expect(
      verifiedPublish(
        storage,
        conditionalSpec('dir/init.json', 1024, EXPECTED_GENERATION_ABSENT, 'KeepTmp'),
        Buffer.from('overwrite'),
      ),
    ).rejects.toMatchObject({
      message: expect.stringContaining(VERIFIED_PUBLISH_CONFLICT_CODE),
      value: { error_type: 'Conflict' },
    });
    expect(storage.text('dir/init.json')).toBe('created');
  });

  it('probes WebDAV If-Match enforcement and falls back gracefully when caller opts into lease+read-back', async () => {
    // Compliant WebDAV: rejects mismatch probe on tmpKey, then succeeds with atomic If-Match.
    const compliantDav = new CasMemoryStorage('webdav');
    await compliantDav.put('dav/state.json', Buffer.from('dav-v1'));
    const etag = (await compliantDav.stat('dav/state.json'))!.etag!;
    await verifiedPublish(
      compliantDav,
      conditionalSpec('dav/state.json', 1024, etag, 'KeepTmp'),
      Buffer.from('dav-v2'),
    );
    expect(compliantDav.text('dav/state.json')).toBe('dav-v2');
    expect(compliantDav.ifMatchCalls.some(call => call.key.includes('.tmp-'))).toBe(true);

    // Non-compliant WebDAV ignoring If-Match: fails closed without opt-in fallback.
    const ignoringDav = new CasMemoryStorage('webdav');
    ignoringDav.ignoreIfMatch = true;
    await ignoringDav.put('dav/state.json', Buffer.from('dav-v1'));
    const ignoreEtag = (await ignoringDav.stat('dav/state.json'))!.etag!;
    await expect(
      verifiedPublish(
        ignoringDav,
        conditionalSpec('dav/state.json', 1024, ignoreEtag, 'KeepTmp'),
        Buffer.from('dav-v2-blocked'),
      ),
    ).rejects.toMatchObject({
      message: expect.stringContaining(VERIFIED_PUBLISH_UNCONDITIONAL_WRITE_CODE),
    });
    expect(ignoringDav.text('dav/state.json')).toBe('dav-v1');

    // Same ignoring WebDAV with allowLeaseReadBackFallback: verifies stat ETag + read-back and succeeds!
    await verifiedPublish(
      ignoringDav,
      conditionalSpec('dav/state.json', 1024, ignoreEtag, 'KeepTmp', { allowLeaseReadBackFallback: true }),
      Buffer.from('dav-v2-fallback'),
    );
    expect(ignoringDav.text('dav/state.json')).toBe('dav-v2-fallback');
  });

  it('handles weak ETags: fails closed by default and falls back cleanly when opted in', async () => {
    const weakStorage = new CasMemoryStorage('s3');
    weakStorage.weakEtagMode = true;
    await weakStorage.put('dir/weak.json', Buffer.from('w1'));
    const weakEtag = (await weakStorage.stat('dir/weak.json'))!.etag!;
    expect(weakEtag.startsWith('W/')).toBe(true);

    await expect(
      verifiedPublish(
        weakStorage,
        conditionalSpec('dir/weak.json', 1024, weakEtag, 'KeepTmp'),
        Buffer.from('w2-blocked'),
      ),
    ).rejects.toBeInstanceOf(CloudStorageError);
    expect(weakStorage.text('dir/weak.json')).toBe('w1');

    await verifiedPublish(
      weakStorage,
      conditionalSpec('dir/weak.json', 1024, weakEtag, 'KeepTmp', { allowLeaseReadBackFallback: true }),
      Buffer.from('w2-fallback'),
    );
    expect(weakStorage.text('dir/weak.json')).toBe('w2-fallback');
  });
});

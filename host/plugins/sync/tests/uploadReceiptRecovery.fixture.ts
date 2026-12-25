import { expect } from 'vitest';
import { compression } from '../../../platform/native/compression/index.ts';
import type { StorageService } from '../../../platform/storage/api.ts';
import { parseJsonLossless } from '../../../platform/util/lossless-json.ts';
import { uploadReceiptStore } from '../repository/upload-receipts.ts';
import { parseChangeKey, pathIdMatchesDevice } from '../src/change-keys.ts';
import { parseChangesPayload } from '../src/download-payload.ts';
import { deviceManifestKey, parseSyncManifest } from '../src/remote-manifest.ts';
import { payloadDigest, type UploadIntent } from '../src/upload-recovery.ts';
import { MemoryStorage, onDevice, type DeviceHost, type DeviceSpec, type SyncResponse } from './pending-convergence.support.ts';

export const plain = 'data_governance_run_sync';
export const progress = 'data_governance_run_sync_with_progress';
export const initial = '2025-01-01T00:00:00Z';

export function shards({ cloud, deviceId }: DeviceSpec) {
  return cloud.keys().filter(key => {
    const parsed = parseChangeKey(key);
    return parsed && parsed.kind !== 'legacy' && pathIdMatchesDevice(parsed.deviceId, deviceId);
  });
}

export function manifest({ cloud, deviceId }: DeviceSpec) {
  const text = cloud.text(deviceManifestKey(deviceId));
  return text === null ? null : parseSyncManifest(text);
}

export async function payload(bytes: Uint8Array) {
  return parseChangesPayload(parseJsonLossless(new TextDecoder().decode(await compression.zstdDecode(bytes))));
}

export function receipts(storage: StorageService, device: DeviceSpec) {
  return uploadReceiptStore(storage, device.deviceId).saved.map(row => JSON.parse(row.object_key) as UploadIntent);
}

export function pending(storage: StorageService) {
  return (['vfs', 'mistakes'] as const).map(db => storage.database(db).pluck<number>(
    "SELECT count(*) FROM __change_log WHERE sync_version=0 AND table_name IN ('todo_lists','review_sessions')"));
}

export async function expectSettled(device: DeviceSpec, seq: number) {
  await onDevice(device, async ({ host, storage }) => {
    expect(pending(storage)).toEqual([0, 0]);
    expect(receipts(storage, device)).toEqual([]);
    await expect(host.ctx.sync.assertNoUnconfirmedUpload()).resolves.toBeUndefined();
  });
  expect(manifest(device)).toMatchObject({ device_id: device.deviceId, published_max_seq: seq });
  expect(shards(device).map(key => parseChangeKey(key))).toMatchObject(
    Array.from({ length: seq }, (_, i) => ({ seq: BigInt(i + 1) })));
}

export async function seed(device: DeviceSpec, lists: number, sessions = 0) {
  await onDevice(device, async ({ storage }) => {
    storage.database('vfs').transaction(tx => {
      for (let i = 1; i <= lists; i++) {
        tx.run(`INSERT INTO todo_lists(id,title,created_at,updated_at,local_version)
          VALUES (?1,?2,?3,?3,7)`, [`list-${i}`, `Plan ${i}`, initial]);
      }
    });
    storage.database('mistakes').transaction(tx => {
      for (let i = 1; i <= sessions; i++) {
        tx.run(`INSERT INTO review_sessions(id,title,start_date,end_date,created_at,updated_at,local_version)
          VALUES (?1,?2,'2025-01-01','2025-01-02',?3,?3,3)`, [`sess-${i}`, `Review ${i}`, initial]);
      }
    });
    expect(pending(storage)).toEqual([lists, sessions]);
  });
}

export async function expectFailure(host: DeviceHost, command: string, message: string, direction = 'upload') {
  const run = host.invoke<SyncResponse>(command, { direction, strategy: 'use_cloud' });
  if (command === plain) await expect(run).rejects.toContain(message);
  else expect(await run).toMatchObject({ success: false, error_message: expect.stringContaining(message) });
}

// The progress command may retry a failed streamed PUT as a buffered PUT.
// Fail every attempt for the same sequence and retain its actual wire bytes.
export async function interrupt(device: DeviceSpec, command: string, seq: bigint, stored = false) {
  const { cloud } = device;
  const put = cloud.put.bind(cloud);
  const attempts = new Map<string, Uint8Array>();
  cloud.put = async (key, bytes) => {
    const parsed = parseChangeKey(key);
    if (!parsed || parsed.kind === 'legacy' || parsed.seq !== seq) return put(key, bytes);
    attempts.set(key, bytes.slice());
    if (stored) await put(key, bytes);
    throw new Error('HTTP 503 interrupted shard');
  };
  try {
    await onDevice(device, async ({ host }) => expectFailure(host, command, 'HTTP 503 interrupted shard'));
  } finally {
    cloud.put = put;
  }
  expect(attempts.size).toBe(1);
  const [key, bytes] = [...attempts][0]!;
  const body = await payload(bytes);
  expect(body.source_seq).toBe(seq);
  expect(body.source_device_id).toBe(device.deviceId);
  expect(manifest(device)).toBeNull();
  expect(cloud.bytes(key)).toEqual(stored ? bytes : null);
  const receipt = await onDevice(device, async ({ host, storage }) => {
    await expect(host.ctx.sync.assertNoUnconfirmedUpload()).rejects.toThrow('E_SYNC_UPLOAD_UNCONFIRMED');
    const saved = receipts(storage, device);
    expect(saved).toHaveLength(Number(seq));
    const match = saved.find(row => row.key === key)!;
    expect(match).toMatchObject({ digest: await payloadDigest(bytes), size: bytes.length });
    expect(match.source).toHaveLength(body.changes.length);
    return match;
  });
  return { key, bytes, body, receipt };
}

// GET (including bounded reads), STAT and LIST can all lag the authoritative
// object store. Conditional creation must still see any committed original.
export class DelayedStorage extends MemoryStorage {
  hidden?: string;
  created: string[] = [];
  override async get(key: string) { return key === this.hidden ? null : super.get(key); }
  override async stat(key: string) { return key === this.hidden ? null : super.stat(key); }
  override async list(prefix: string) { return (await super.list(prefix)).filter(file => file.key !== this.hidden); }
  override async putIfAbsent(key: string, bytes: Uint8Array) {
    const created = await super.putIfAbsent(key, bytes);
    if (created) this.created.push(key);
    return created;
  }
}

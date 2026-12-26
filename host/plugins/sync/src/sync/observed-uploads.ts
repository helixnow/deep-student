import { deviceIdShortHash } from '../../../sync-providers/api.ts';
import type { SyncManifest } from '../merge.ts';
import { deviceManifestKey } from '../remote-manifest.ts';

type Manifests = ReadonlyMap<string, SyncManifest>;
const maxSeq = (left: bigint, right: bigint) => left > right ? left : right;

/** A peer can consume a verified shard before its writer publishes a
 * manifest. The cursor only permits recovery to recheck the original
 * shard and local receipt. It never acknowledges a journal entry itself. */
function observedUploadSequence(manifests: Manifests, deviceId: string): bigint | null {
  const own = manifests.get(deviceManifestKey(deviceId));
  if (own && (own.device_id !== deviceId || own.status !== 'Complete' || own.superseded_by != null)) return null;
  let observed = BigInt(own?.published_max_seq ?? 0);
  const ids = [deviceId, deviceIdShortHash(deviceId)];
  for (const [key, peer] of manifests) {
    if (!peer.device_id || peer.device_id === deviceId || peer.status !== 'Complete'
        || peer.superseded_by != null || key !== deviceManifestKey(peer.device_id)) continue;
    for (const id of ids) {
      if (!Object.hasOwn(peer.cursors, id)) continue;
      observed = maxSeq(observed, BigInt(peer.cursors[id]!));
    }
  }
  return observed;
}

// A stale LIST can omit a peer even on the second read. Keep the highest
// observation across both inventories unless the writer identity changed.
export async function observedUploadLimit(
  deviceId: string, latestReceipt: bigint, manifests: Manifests, refresh: () => Promise<Manifests>,
): Promise<bigint> {
  const first = observedUploadSequence(manifests, deviceId);
  if (first === null) return 0n;
  if (first >= latestReceipt) return first;
  const second = observedUploadSequence(await refresh(), deviceId);
  if (second === null) return 0n;
  return maxSeq(first, second);
}

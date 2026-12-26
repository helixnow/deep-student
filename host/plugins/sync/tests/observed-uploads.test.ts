import { expect, it, vi } from 'vitest';
import { deviceIdShortHash } from '../../sync-providers/api.ts';
import { createManifest } from '../src/merge.ts';
import { deviceManifestKey } from '../src/remote-manifest.ts';
import { observedUploadLimit } from '../src/sync/observed-uploads.ts';

function peerInventory(seq: bigint) {
  const peer = createManifest('peer', {});
  peer.cursors[deviceIdShortHash('writer')] = seq;
  return new Map([[deviceManifestKey('peer'), peer]]);
}

it('uses the observed prefix even when the second LIST omits its peer', async () => {
  const refresh = vi.fn(async () => new Map());
  expect(await observedUploadLimit('writer', 2n, peerInventory(1n), refresh)).toBe(1n);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('refreshes only incomplete observations and preserves large sequence numbers', async () => {
  const last = 9007199254740993n;
  const refresh = vi.fn(async () => peerInventory(last));
  expect(await observedUploadLimit('writer', last, peerInventory(last - 1n), refresh)).toBe(last);
  expect(await observedUploadLimit('writer', last, peerInventory(last), refresh)).toBe(last);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('discards earlier observations if the refreshed manifest supersedes the writer', async () => {
  const own = { ...createManifest('writer', {}), superseded_by: 'replacement' };
  const refresh = async () => new Map([[deviceManifestKey('writer'), own]]);
  expect(await observedUploadLimit('writer', 2n, peerInventory(1n), refresh)).toBe(0n);
});

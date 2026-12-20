import './local-runtime-fixture.ts';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { encodeAssetKeySegments } from '../src/asset-filenames.ts';
import { classifyBlobs, classifyAssets, mergeBlobManifests, mergeAssetManifests, type BlobEntry, type AssetEntry } from '../src/unsynced-classification.ts';

const dirs: string[] = [];
function directory() { const dir = mkdtempSync(join(tmpdir(), 'sync-unsynced-')); dirs.push(dir); return dir; }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const blob = (path: string, cipher: string | null, updated = '2026-08-24T00:00:00Z'): BlobEntry => ({
  relative_path: path, size: 1n, updated_at: updated, cipher_sha256: cipher,
});
const asset = (sha: string, cipher: string | null): AssetEntry => ({
  sha256: sha, size: 1n, updated_at: '2026-08-24T00:00:00Z', cipher_sha256: cipher, revision: 0n,
});

it('discards deleted candidates before comparing revision or encryption status, independent of listing order', () => {
  const deleted = { key: { deleted_at: '2026-08-25T00:00:00Z' } };
  const recreated = '2026-08-26T00:00:00Z';
  const archived = { ...asset('old', 'encrypted'), revision: 7n };
  const current = { ...asset('current', null), revision: 1n, updated_at: recreated };
  const manifest = <T>(entry: T) => ({ updated_at: '', entries: new Map([['key', entry]]) });
  const assets = [manifest(archived), manifest(current)];
  const blobs = [manifest(blob('a.bin', 'cipher')), manifest(blob('b.bin', null, recreated))];
  for (const order of [assets, assets.slice().reverse()]) {
    const previous = new Map<string, AssetEntry>();
    expect(mergeAssetManifests(order, deleted, previous).entries.get('key')).toEqual(current);
    expect(previous.get('key')).toEqual(archived);
  }
  for (const order of [blobs, blobs.slice().reverse()]) {
    expect(mergeBlobManifests(order, deleted).entries.get('key')?.relative_path).toBe('b.bin');
  }
});

it('classify_blobs_distinguishes_present_pending_and_legacy_plaintext', async () => {
  const dir = join(directory(), 'vfs_blobs');
  const present = createHash('sha256').update('x').digest('hex');
  const missing = 'a'.repeat(64), legacy = 'b'.repeat(64), evil = 'e'.repeat(64);
  const relative = (hash: string) => `${hash.slice(0, 2)}/${hash}.bin`;
  mkdirSync(join(dir, present.slice(0, 2)), { recursive: true });
  writeFileSync(join(dir, relative(present)), 'x');
  const manifest = { updated_at: '', entries: new Map([
    [present, blob(relative(present), 'c1')], [missing, blob(relative(missing), 'c2')],
    [legacy, blob(relative(legacy), null)], [evil, blob('../escape.bin', 'c3')],
    ['invalid-hash', blob('aa/invalid-hash.bin', null)],
  ]) };
  const kinds = new Map((await classifyBlobs(manifest, dir, true)).map(item => [item.key, item.kind]));
  expect(kinds.has(present)).toBe(false);
  expect(kinds.get(missing)).toBe('downloadPending');
  expect(kinds.get(legacy)).toBe('legacyPlaintext');
  expect(kinds.get(evil)).toBe('invalidKey');
  expect(kinds.get('invalid-hash')).toBe('invalidKey');
  const plain = new Map((await classifyBlobs(manifest, dir, false)).map(item => [item.key, item.kind]));
  expect(plain.get(legacy)).toBe('downloadPending');
  writeFileSync(join(dir, relative(present)), 'y');
  utimesSync(join(dir, relative(present)), 100, 100);
  expect((await classifyBlobs(manifest, dir, false)).find(item => item.key === present))
    .toMatchObject({ kind: 'downloadPending', detail: expect.stringContaining('校验值不符') });
  writeFileSync(join(dir, relative(present)), '');
  expect((await classifyBlobs(manifest, dir, false)).find(item => item.key === present))
    .toMatchObject({ kind: 'downloadPending', detail: expect.stringContaining('0 字节') });
});

it('classify_assets_reports_case_conflict_sanitized_conflict_and_invalid_key', async () => {
  const dir = directory(); const active = join(dir, 'active'); const app = join(dir, 'app_data');
  mkdirSync(join(active, 'images'), { recursive: true });
  writeFileSync(join(active, 'images/Photo.PNG'), 'local');
  const encoded = encodeAssetKeySegments('active', 'documents', ['report?.md']);
  const manifest = { updated_at: '', entries: new Map([
    ['active/images/Photo.PNG', { ...asset(createHash('sha256').update('local').digest('hex'), 'c1'), size: 5n }],
    ['active/images/photo.png', asset('sha-other', 'c2')],
    ['active/documents/report?.md', asset('sha-a', 'c3')], [encoded, asset('sha-b', 'c4')],
    ['active/only-two', asset('sha-c', 'c5')], ['active/audio/lecture.mp3', asset('sha-d', 'c6')],
    ['active/videos/old.mp4', asset('sha-e', null)],
  ]) };
  const items = await classifyAssets(manifest, active, app, true);
  const kinds = new Map(items.map(item => [item.key, item.kind]));
  expect(kinds.has('active/images/Photo.PNG')).toBe(false);
  expect(kinds.get('active/images/photo.png')).toBe('caseConflict');
  expect(items.find(item => item.key === 'active/images/photo.png')!.counterpart).toBe('active/images/Photo.PNG');
  expect(kinds.get('active/documents/report?.md')).toBe('sanitizedNameConflict');
  expect(kinds.get('active/only-two')).toBe('invalidKey');
  expect(kinds.get('active/audio/lecture.mp3')).toBe('downloadPending');
  expect(kinds.get('active/videos/old.mp4')).toBe('legacyPlaintext');
});

it('merge_blob_manifests_prefers_cipher_entries_over_plaintext', () => {
  const older = { updated_at: '', entries: new Map([['h1', blob('ab/a.bin', 'cipher', '2026-08-01T00:00:00Z')]]) };
  const newer = { updated_at: '', entries: new Map([['h1', blob('ab/a.bin', null, '2026-08-20T00:00:00Z')]]) };
  expect(mergeBlobManifests([older, newer]).entries.get('h1')!.cipher_sha256).not.toBeNull();
});

it('recognizes original decomposed names on the uploader and portable names on the receiver', async () => {
  const source = directory(), receiver = directory();
  const name = 'revi\u0301sion.txt';
  const key = encodeAssetKeySegments('active', 'documents', [name]);
  const manifest = { updated_at: '', entries: new Map([[key, asset(createHash('sha256').update('x').digest('hex'), null)]]) };
  for (const dir of [source, receiver]) mkdirSync(join(dir, 'documents'));
  writeFileSync(join(source, 'documents', name), 'x');
  writeFileSync(join(receiver, key.slice('active/'.length)), 'x');
  expect(await classifyAssets(manifest, source, source, false)).toEqual([]);
  expect(await classifyAssets(manifest, receiver, receiver, false)).toEqual([]);
});

it('merge_asset_manifests_higher_revision_wins', () => {
  const low = { updated_at: '', entries: new Map([['active/images/a.png', { ...asset('sha-old', null), revision: 1n }]]) };
  const high = { updated_at: '', entries: new Map([['active/images/a.png', { ...asset('sha-new', null), revision: 3n }]]) };
  expect(mergeAssetManifests([high, low]).entries.get('active/images/a.png')!.sha256).toBe('sha-new');
});

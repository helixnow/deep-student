import './local-runtime-fixture.ts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { createStorageService } from '../../../platform/storage/service.ts';
import { createBackupCrypto } from '../../../platform/secrets/backup-crypto.ts';
import { deviceIdShortHash, type CloudStorage } from '../../sync-providers/api.ts';
import type { SyncStateStore } from '../../sync-support/api.ts';
import { createPayloadCodec } from '../src/payload.ts';
import { syncWorkspaceDatabases, type WorkspaceSyncOptions } from '../src/workspace-sync.ts';
import { downloadWorkspacesManifest, publishWorkspaceManifest, WORKSPACE_MANIFEST_PREFIX } from '../src/workspace-manifest.ts';
import { markWorkspaceDeletions } from '../src/file-deletions.ts';
import type { AsyncTombstoneWriter } from '../src/tombstone-needs.ts';

const dirs: string[] = [];
function directory() { const root = mkdtempSync(join(tmpdir(), 'sync-workspaces-')); dirs.push(root); return root; }
afterEach(() => { for (const root of dirs.splice(0)) rmSync(root, { recursive: true, force: true }); });
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const real = createBackupCrypto();
const backup = { ...real, createFileCipherSession: (pw: string) => real.createFileCipherSession(pw, { mCost: 8, tCost: 1, pCost: 1 }) };
class MemoryCloud {
  files = new Map<string, Uint8Array>();
  truncate = false;
  providerName = () => 'memory'; instanceBindingHint = () => 'workspace-tests';
  get = async (key: string) => this.files.get(key) ?? null;
  put = async (key: string, bytes: Uint8Array) => { this.files.set(key, bytes.slice()); };
  delete = async (key: string) => { this.files.delete(key); };
  listOutcome = async (prefix: string) => ({ files: [...this.files].filter(([key]) => key.startsWith(prefix))
    .map(([key, bytes]) => ({ key, size: bytes.length, lastModified: '2026-01-01T00:00:00Z' })), truncated: false });
  stat = async (key: string) => this.files.has(key) ? { key, size: this.files.get(key)!.length } : null;
  putFile = async (key: string, path: string) => { const bytes = readFileSync(path); await this.put(key, this.truncate ? bytes.subarray(0, bytes.length - 1) : bytes); return hash(bytes); };
  getFile = async (key: string, path: string, expected?: string | null) => {
    const bytes = this.files.get(key)!; expect(hash(bytes)).toBe(expected);
    mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes); return hash(bytes);
  };
  supportsResumableDownload = () => false;
  storage() { return this as unknown as CloudStorage; }
}
async function options(deviceId: string, password: string | null): Promise<WorkspaceSyncOptions> {
  const root = directory();
  return {
    deviceId, codec: await createPayloadCodec(backup, password),
    localStorage: createStorageService({ baseDir: root, dataLocalDir: root }),
    openState: () => ({ bindInstance: vi.fn(), getTombstoneWatermark: () => 0n, setTombstoneWatermark: vi.fn() }) as unknown as SyncStateStore,
    tombstones: {
      downloadWorkspaceTombstones: async () => ({ entries: {}, updated_at: '' }),
      downloadWorkspaceTombstonesAfter: async () => [{ entries: {}, updated_at: '' }, []],
      validateTombstoneTimestamp: vi.fn(), pathModifiedAfter: () => false,
    },
    isCancelled: () => false,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
}
function createDatabase(root: string, id: string, content: string, opts: WorkspaceSyncOptions, registered = true) {
  const path = join(root, 'workspaces', `${id}.db`); mkdirSync(dirname(path), { recursive: true });
  const db = opts.localStorage.openFile(path);
  try {
    if (registered) {
      db.exec('CREATE TABLE workspace(id TEXT PRIMARY KEY)');
      db.run('INSERT INTO workspace VALUES (?)', [id.slice(3)]);
    }
    db.exec('CREATE TABLE notes(id TEXT PRIMARY KEY, content TEXT)');
    db.run("INSERT INTO notes VALUES ('n1', ?)", [content]);
  }
  finally { opts.localStorage.close(db); }
  return path;
}
function readNote(root: string, id: string, opts: WorkspaceSyncOptions) {
  const db = opts.localStorage.openFile(join(root, 'workspaces', `${id}.db`));
  try { return db.pluck("SELECT content FROM notes WHERE id='n1'"); } finally { opts.localStorage.close(db); }
}

function workspaceFile(root: string, id: string, opts: WorkspaceSyncOptions, owner: string | null = id) {
  const path = join(root, 'workspaces', `ws_${id}.db`);
  mkdirSync(dirname(path), { recursive: true });
  const db = opts.localStorage.openFile(path);
  try {
    db.exec('CREATE TABLE workspace(id TEXT PRIMARY KEY, name TEXT)');
    if (owner !== null) db.run("INSERT INTO workspace VALUES (?, '测量电阻')", [owner]);
  } finally { opts.localStorage.close(db); }
  return path;
}

it.each(['Upload', 'Download', 'Bidirectional'] as const)('does not publish an empty local workspace after a lookup (%s)', async direction => {
  const cloud = new MemoryCloud(), a = await options('author', null), b = await options('reader', null);
  const source = directory(), dest = directory(), id = 'ws_lesson';
  workspaceFile(source, id, a);
  const shell = workspaceFile(dest, id, b, null);
  try {
    await syncWorkspaceDatabases(cloud.storage(), source, 'Upload', a);
    const before = (await downloadWorkspacesManifest(cloud.storage(), a)).entries;
    utimesSync(shell, Date.now() / 1000 + 30, Date.now() / 1000 + 30);
    const sync = syncWorkspaceDatabases(cloud.storage(), dest, direction, b);
    if (direction === 'Upload') await expect(sync).rejects.toThrow('工作区');
    else await sync;
    expect((await downloadWorkspacesManifest(cloud.storage(), a)).entries).toEqual(before);
    const db = b.localStorage.openFile(shell);
    try { expect(db.pluck('SELECT id FROM workspace')).toBe(direction === 'Upload' ? undefined : id); }
    finally { b.localStorage.close(db); }
    if (direction !== 'Upload') expect(readdirSync(dirname(shell)).some(name => name.startsWith('ws_ws_lesson.db.conflict-'))).toBe(true);
  } finally { a.codec.dispose(); b.codec.dispose(); }
});

it.each([null, 'another', 'unrelated-db'])('a newer SQLite snapshot without the expected owner never replaces the local workspace (%s)', async owner => {
  const cloud = new MemoryCloud(), a = await options('reader', null), root = directory();
  const logical = 'ws_lesson', id = 'ws_' + logical, local = workspaceFile(root, logical, a);
  const bytes = readFileSync(owner === 'unrelated-db'
    ? createDatabase(directory(), id, 'not a workspace', a, false) : workspaceFile(directory(), logical, a, owner)), sha256 = hash(bytes);
  const key = `data_governance/workspaces/${id}/${sha256}.db`;
  await cloud.put(key, bytes);
  const updated_at = new Date(Date.now() + 60_000).toISOString();
  await publishWorkspaceManifest(cloud.storage(), { updated_at, entries: new Map([[id, {
    sha256, size: BigInt(bytes.length), updated_at, source_sha256: sha256, object_key: key,
    device_id: 'older-device', base_sha256: null, revision: 2n, cipher_sha256: null, cipher_size: null,
  }]]) }, a);
  try {
    await expect(syncWorkspaceDatabases(cloud.storage(), root, 'Download', a)).rejects.toThrow('工作区');
    const db = a.localStorage.openFile(local);
    try { expect(db.pluck('SELECT id FROM workspace')).toBe(logical); }
    finally { a.localStorage.close(db); }
  } finally { a.codec.dispose(); }
});

it('repairs only placeholders in the upload phase of a two-pass sync and leaves them intact on interruption', async () => {
  const cloud = new MemoryCloud(), a = await options('author', 'pw'), b = await options('reader', 'pw');
  const source = directory(), dest = directory(), id = 'ws_lesson';
  workspaceFile(source, id, a);
  workspaceFile(source, 'other', a);
  const shell = workspaceFile(dest, id, b, null);
  const pass = { ...b, recoverWorkspacePlaceholders: true };
  try {
    await syncWorkspaceDatabases(cloud.storage(), source, 'Upload', a);
    const before = (await downloadWorkspacesManifest(cloud.storage(), a)).entries;
    const original = readFileSync(shell), download = cloud.getFile;
    cloud.getFile = async () => { throw new Error('interrupted'); };
    await expect(syncWorkspaceDatabases(cloud.storage(), dest, 'Upload', pass)).rejects.toThrow('interrupted');
    expect(readFileSync(shell)).toEqual(original);
    cloud.getFile = download;
    await syncWorkspaceDatabases(cloud.storage(), dest, 'Upload', pass);
    const db = b.localStorage.openFile(shell);
    try { expect(db.pluck('SELECT id FROM workspace')).toBe(id); }
    finally { b.localStorage.close(db); }
    expect(existsSync(join(dirname(shell), 'ws_other.db'))).toBe(false);
    expect((await downloadWorkspacesManifest(cloud.storage(), a)).entries).toEqual(before);
  } finally { a.codec.dispose(); b.codec.dispose(); }
});

it.each(['current', 'old', 'already acknowledged'])('keeps the distinct workspace whose file stem equals the deleted logical ID (%s)', async version => {
  const cloud = new MemoryCloud(), a = await options('author', null), b = await options('reader', null);
  const source = directory(), dest = directory(), id = 'ws_lesson';
  workspaceFile(source, id, a);
  workspaceFile(source, 'lesson', a);
  try {
    await syncWorkspaceDatabases(cloud.storage(), source, 'Upload', a);
    await syncWorkspaceDatabases(cloud.storage(), dest, 'Download', b);
    const db = b.localStorage.database('chat_v2');
    db.exec(`CREATE TABLE workspace_index(workspace_id TEXT PRIMARY KEY, deleted_at TEXT);
      INSERT INTO workspace_index VALUES ('lesson',NULL);
      CREATE TABLE __sync_delete_versions(table_name TEXT, record_id TEXT);
      INSERT INTO __sync_delete_versions VALUES ('workspace_index','ws_lesson')`);
    const at = new Date(Date.now() + 30_000).toISOString();
    const manifest = { entries: {} as Record<string, { deleted_at: string; device_id: string }>, updated_at: at };
    if (version === 'current') {
      const writer = { downloadWorkspaceTombstonesForDevice: async () => manifest,
        uploadWorkspaceTombstones: vi.fn(), pruneTombstones: vi.fn() } as unknown as AsyncTombstoneWriter;
      await markWorkspaceDeletions(cloud.storage(), [[id, at]], { ...a, tombstones: writer });
      expect(Object.keys(manifest.entries)).toEqual(['ws_ws_lesson']);
    } else manifest.entries[id] = { deleted_at: at, device_id: a.deviceId };
    b.tombstones = { ...b.tombstones, downloadWorkspaceTombstones: async () => manifest,
      downloadWorkspaceTombstonesAfter: async () => [version === 'already acknowledged' ? { entries: {}, updated_at: at } : manifest, []] };
    await syncWorkspaceDatabases(cloud.storage(), dest, 'Bidirectional', b);
    expect(existsSync(join(dest, 'workspaces', 'ws_lesson.db'))).toBe(true);
    expect(existsSync(join(dest, 'workspaces', 'ws_ws_lesson.db'))).toBe(false);
    expect([...(await downloadWorkspacesManifest(cloud.storage(), b)).entries.keys()]).toEqual(['ws_lesson']);
  } finally { a.codec.dispose(); b.codec.dispose(); }
});

it('does not republish an older SQLite snapshot when several revisions keep the original mtime', async () => {
  const cloud = new MemoryCloud(), a = await options('publisher', null), b = await options('reader', null);
  const dirA = directory(), dirB = directory(), dirC = directory(), id = 'ws_tied';
  const path = createDatabase(dirA, id, '原始解答', a);
  const push = async () => {
    utimesSync(path, 1770000000, 1770000000);
    await syncWorkspaceDatabases(cloud.storage(), dirA, 'Bidirectional', a);
  };
  try {
    await push();
    await syncWorkspaceDatabases(cloud.storage(), dirB, 'Download', b);
    const first = (await downloadWorkspacesManifest(cloud.storage(), a)).entries.get(id)!;
    expect(first.source_sha256).not.toBe(first.sha256);
    for (const content of ['第二解答', '第三解答']) {
      const db = a.localStorage.openFile(path);
      try { db.run("UPDATE notes SET content = ? WHERE id='n1'", [content]); }
      finally { a.localStorage.close(db); }
      await push();
    }
    await syncWorkspaceDatabases(cloud.storage(), dirB, 'Bidirectional', b);
    await syncWorkspaceDatabases(cloud.storage(), dirC, 'Download', { ...b, deviceId: 'new-device' });
    expect(readNote(dirB, id, b)).toBe('第三解答');
    expect(readNote(dirC, id, b)).toBe('第三解答');
    expect((await downloadWorkspacesManifest(cloud.storage(), a)).entries.get(id)).toMatchObject({
      revision: 3n, device_id: 'publisher',
    });
  } finally { a.codec.dispose(); b.codec.dispose(); }
});

it('workspace_upload_fails_when_remote_object_size_mismatches', async () => {
  const cloud = new MemoryCloud(); cloud.truncate = true; const a = await options('a', 'pw'); const root = directory();
  createDatabase(root, 'ws_size_mismatch', 'must-not-publish', a);
  try {
    await expect(syncWorkspaceDatabases(cloud.storage(), root, 'Upload', a)).rejects.toThrow('上传后大小不一致或对象不存在');
    expect((await downloadWorkspacesManifest(cloud.storage(), a)).entries.has('ws_size_mismatch')).toBe(false);
  } finally { a.codec.dispose(); }
});

it('regression_c8_upload_path_verifies_size: file manifests also require byte readback', async () => {
  const cloud = new MemoryCloud(), a = await options('file-manifest-readback', null), root = directory();
  createDatabase(root, 'ws_verify', 'verified manifest', a);
  const get = cloud.get;
  cloud.get = async key => {
    const bytes = await get(key);
    if (bytes !== null && key.startsWith(WORKSPACE_MANIFEST_PREFIX)) { const wrong = Uint8Array.from(bytes); wrong[0]! ^= 255; return wrong; }
    return bytes;
  };
  try { await expect(syncWorkspaceDatabases(cloud.storage(), root, 'Upload', a)).rejects.toThrow('文件级工作区清单 上传后回读不一致'); }
  finally { a.codec.dispose(); }
});

it.each([
  ['file_e2ee_workspace_roundtrip_between_encrypted_devices', 'shared-pw', 'encrypted note'],
  ['file_e2ee_workspace_plaintext_mode_unaffected', null, 'plain note'],
])('%s', async (_name, password, content) => {
  const cloud = new MemoryCloud(); const a = await options('device-a', password); const b = await options('device-b', password);
  const dirA = directory(), dirB = directory(); createDatabase(dirA, 'ws_e2ee_rt', content!, a);
  try {
    await syncWorkspaceDatabases(cloud.storage(), dirA, 'Upload', a);
    const objects = [...cloud.files].filter(([key]) => key.startsWith('data_governance/workspaces/'));
    expect(objects).toHaveLength(1); const [key, bytes] = objects[0]!;
    expect(real.isEncryptedBackup(bytes)).toBe(password !== null);
    const entry = (await downloadWorkspacesManifest(cloud.storage(), a)).entries.get('ws_e2ee_rt')!;
    expect(entry.cipher_sha256).toBe(password === null ? null : hash(bytes));
    expect(entry.cipher_size).toBe(password === null ? null : BigInt(bytes.length));
    expect(key).toContain(entry.sha256);
    if (password !== null) expect(entry.cipher_sha256).not.toBe(entry.sha256);
    await syncWorkspaceDatabases(cloud.storage(), dirB, 'Download', b);
    expect(readNote(dirB, 'ws_e2ee_rt', b)).toBe(content);
  } finally { a.codec.dispose(); b.codec.dispose(); }
});

it.each([true, false])('workspace tombstone awaits an asynchronous pathModifiedAfter (resolves %s)', async modified => {
  const cloud = new MemoryCloud(); const a = await options('tombstone-await', null); const root = directory();
  const path = createDatabase(root, 'ws_tombstone_await', 'local note', a);
  const asked: string[] = [];
  a.tombstones = { ...a.tombstones,
    downloadWorkspaceTombstonesAfter: async () => [{ entries: { ws_tombstone_await: { deleted_at: '2026-01-01T00:00:00Z', device_id: 'other' } }, updated_at: '' }, []],
    pathModifiedAfter: async (target: string) => { asked.push(target); return modified; } };
  try {
    await syncWorkspaceDatabases(cloud.storage(), root, 'Download', a);
    expect(asked).toEqual([path]);
    expect(existsSync(path)).toBe(modified);
  } finally { a.codec.dispose(); }
});

it('file_manifest_publish_uses_neutral_object_name', async () => {
  const cloud = new MemoryCloud(); const a = await options('r12-file-manifest-device', null); const root = directory();
  createDatabase(root, 'ws_r12_names', 'hashed path note', a);
  try {
    await syncWorkspaceDatabases(cloud.storage(), root, 'Upload', a);
    const key = [...cloud.files.keys()].find(key => key.startsWith(`${WORKSPACE_MANIFEST_PREFIX}/`))!;
    expect(key).toMatch(/\/[0-9a-f-]{36}\.json$/u);
    expect(key).not.toContain(a.deviceId); expect(key).not.toContain(deviceIdShortHash(a.deviceId));
    expect(key.split('/').at(-1)).not.toMatch(/^\d{13}/u);
  } finally { a.codec.dispose(); }
});

it('file_manifest_download_reads_legacy_raw_device_dir', async () => {
  const cloud = new MemoryCloud(); const a = await options('reader', null);
  await cloud.put(`${WORKSPACE_MANIFEST_PREFIX}/device-legacy-raw/1-seed.json`, Buffer.from(JSON.stringify({ entries: {
    ws_legacy_name: { sha256: 'aa'.repeat(32), size: 1, updated_at: '2026-08-01T00:00:00Z', device_id: 'device-legacy-raw', revision: 1 },
  }, updated_at: '2026-08-01T00:00:00Z' })));
  try { expect((await downloadWorkspacesManifest(cloud.storage(), a)).entries.has('ws_legacy_name')).toBe(true); }
  finally { a.codec.dispose(); }
});

async function legacy(cloud: MemoryCloud, a: WorkspaceSyncOptions, root: string, id: string, content: string) {
  const path = createDatabase(root, id, content, a); const bytes = readFileSync(path); const sha256 = hash(bytes);
  const key = `data_governance/workspaces/${id}/${sha256}.db`; await cloud.put(key, bytes);
  await publishWorkspaceManifest(cloud.storage(), { entries: new Map([[id, {
    sha256, size: BigInt(bytes.length), updated_at: '2026-01-01T00:00:00Z', source_sha256: sha256,
    object_key: key, device_id: 'legacy', base_sha256: null, revision: 1n, cipher_sha256: null, cipher_size: null,
  }]]), updated_at: '' }, a);
}
it('file_e2ee_workspace_rejects_legacy_plaintext_entry', async () => {
  const cloud = new MemoryCloud(); const a = await options('seed', 'shared-pw'); const dest = directory();
  try {
    await legacy(cloud, a, directory(), 'ws_legacy', 'legacy plaintext note');
    const error = await syncWorkspaceDatabases(cloud.storage(), dest, 'Download', a).catch(e => e as Error);
    expect(error).toBeInstanceOf(Error);
    for (const text of ['E_SYNC_E2EE_PLAINTEXT_LEGACY_REJECTED', 'cipher_sha256', '拒绝下载', '加密密码']) expect((error as Error).message).toContain(text);
    expect(existsSync(join(dest, 'workspaces/ws_legacy.db'))).toBe(false);
  } finally { a.codec.dispose(); }
});
it('file_e2ee_workspace_migrates_legacy_plaintext_entry_on_upload', async () => {
  const cloud = new MemoryCloud(); const a = await options('migrator', 'shared-pw'); const b = await options('reader', 'shared-pw');
  const source = directory(), dest = directory();
  try {
    await legacy(cloud, a, source, 'ws_migrate', 'note to migrate');
    await syncWorkspaceDatabases(cloud.storage(), source, 'Upload', a);
    const entry = (await downloadWorkspacesManifest(cloud.storage(), a)).entries.get('ws_migrate')!;
    expect(entry.cipher_sha256).not.toBeNull(); expect(real.isEncryptedBackup(cloud.files.get(entry.object_key!)!)).toBe(true);
    await syncWorkspaceDatabases(cloud.storage(), dest, 'Download', b);
    expect(readNote(dest, 'ws_migrate', b)).toBe('note to migrate');
  } finally { a.codec.dispose(); b.codec.dispose(); }
});

it.each([Buffer.from('not a database'), Buffer.alloc(0)])('a matching hash cannot make an invalid SQLite download replace the live workspace (%#)', async payload => {
  const cloud = new MemoryCloud(), a = await options('local-device', null), root = directory();
  const id = 'ws_research', path = createDatabase(root, id, 'keep this note', a);
  const sha256 = hash(payload);
  const key = `data_governance/workspaces/${id}/${sha256}.db`;
  await cloud.put(key, payload);
  const updated_at = new Date(Date.now() + 60000).toISOString();
  await publishWorkspaceManifest(cloud.storage(), { updated_at, entries: new Map([[id, {
    sha256, size: BigInt(payload.length), updated_at, source_sha256: sha256, object_key: key,
    device_id: 'peer', base_sha256: null, revision: 1n, cipher_sha256: null, cipher_size: null,
  }]]) }, a);
  try {
    await expect(syncWorkspaceDatabases(cloud.storage(), root, 'Download', a)).rejects.toThrow('工作区数据库同步部分失败');
    expect(existsSync(path)).toBe(true);
    expect(readNote(root, id, a)).toBe('keep this note');
  } finally { a.codec.dispose(); }
});

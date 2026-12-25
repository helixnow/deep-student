import { afterEach, describe, expect, it, vi } from 'vitest';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestHost } from '../../../kernel/testing.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { Connection } from '../../../platform/storage/connection.ts';
import { PROFILES } from '../../../platform/storage/profiles.ts';
import { DataSpaceManager } from '../../../platform/storage/data-space.ts';
import * as backupCommon from '../../../platform/storage/backup-common.ts';
import { createStorageService, type StorageServiceImpl } from '../../../platform/storage/service.ts';
import type { CryptoPublication, CryptoPublicationJournal } from '../../../platform/secrets/api.ts';
import { createSessionWithConn, listSessionsWithConn } from '../../chat/api.ts';
import {
  markFull, newManifest, persistentDomainRegistry, saveManifest, sha256File, updateCoverage, type BackupManifest,
} from '../src/manifest.ts';
import {
  createBackupHost, hostBackupRoot, installSyncService, waitForJob, writeBackup,
} from './helpers.ts';
import { createBackup, findBackup, verifyWithAssets } from '../src/backup-manager.ts';
import { AUTO_BACKUP_INITIAL_DELAY_MS, createAutoBackupScheduler } from '../src/auto-backup-scheduler.ts';
import { Operations } from '../src/operations.ts';
import { initAuditTable, newAuditLog, saveAuditLog } from '../repository/audit.ts';

const hosts: TestHost[] = [];
const storages: StorageServiceImpl[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.dispose();
  for (const storage of storages.splice(0)) storage.dispose();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createPublication(): CryptoPublication {
  return {
    journalPath: root => join(root, '.crypto_restore_journal.json'),
    rollbackDir: root => join(root, '.crypto_restore_rollback'),
    async writeJournal(root: string, journal: CryptoPublicationJournal) {
      writeFileSync(join(root, '.crypto_restore_journal.json'), JSON.stringify(journal));
    },
    async removeJournal(root: string) {
      const path = join(root, '.crypto_restore_journal.json');
      if (existsSync(path)) rmSync(path, { force: true });
    },
    async recover() { return 'Clean'; },
  };
}

function createSentinelDb(path: string, marker: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const conn = new Connection(path, { label: 'sentinel', profile: PROFILES.plain });
  try {
    conn.exec('CREATE TABLE IF NOT EXISTS sentinel(id INTEGER PRIMARY KEY, label TEXT NOT NULL)');
    conn.run('INSERT OR REPLACE INTO sentinel (id, label) VALUES (1, ?1)', [marker]);
  } finally {
    conn.close();
  }
}

function readSentinelMarker(path: string): string | null {
  const conn = new Connection(path, { label: 'sentinel-read', profile: PROFILES.plain, mustExist: true });
  try {
    return conn.pluck<string>('SELECT label FROM sentinel WHERE id = 1') ?? null;
  } finally {
    conn.close();
  }
}

function auditProbeRows(db: Pick<SqlExecutor, 'all'>) {
  return db.all("SELECT * FROM __audit_log WHERE target LIKE 's5-15/%' ORDER BY id");
}

function readArchivedAudit(root: string, backupId: string) {
  const db = new Connection(join(root, backupId, 'databases', 'audit.db'), {
    label: 'archived-audit', profile: PROFILES.plain, mustExist: true,
  });
  try { return auditProbeRows(db); }
  finally { db.close(); }
}

function seedCoreDbsInSlot(slotDir: string, marker: string): void {
  for (const id of ['vfs', 'llm_usage', 'chat_v2', 'mistakes'] as const) {
    const dbPath = id === 'vfs' ? join(slotDir, 'databases', 'vfs.db') : join(slotDir, `${id}.db`);
    createSentinelDb(dbPath, `${id}:${marker}`);
  }
}

function buildFullSnapshot(backupId: string, sourceDir: string): { manifest: BackupManifest; files: Record<string, Uint8Array> } {
  const manifest = newManifest('0.0.0-test');
  manifest.backup_id = backupId;
  manifest.created_at = '2026-01-01T00:00:00.000Z';
  manifest.key_policy = 'not_present';
  const files: Record<string, Uint8Array> = {};
  for (const id of ['vfs', 'llm_usage', 'chat_v2', 'mistakes'] as const) {
    const srcPath = id === 'vfs' ? join(sourceDir, 'databases', 'vfs.db') : join(sourceDir, `${id}.db`);
    const bytes = readFileSync(srcPath);
    files[`${id}.db`] = bytes;
    manifest.files.push({
      path: `${id}.db`,
      size: bytes.length,
      sha256: sha256File(srcPath, bytes.length),
      database_id: id,
    });
  }
  const audit = 'databases/audit.db';
  const auditPath = join(sourceDir, audit);
  const auditBytes = readFileSync(auditPath);
  files[audit] = auditBytes;
  manifest.files.push({ path: audit, size: auditBytes.length, sha256: sha256File(auditPath, auditBytes.length) });
  for (const spec of persistentDomainRegistry()) {
    if (spec.id.startsWith('database:')) {
      const id = spec.id.slice('database:'.length);
      updateCoverage(manifest, spec.id, 'complete', [`${id}.db`]);
    } else if (spec.id === 'audit') {
      updateCoverage(manifest, spec.id, 'complete', [audit]);
    } else {
      updateCoverage(manifest, spec.id, 'absent', []);
    }
  }
  markFull(manifest);
  return { manifest, files };
}

async function createRestoreHost({ legacyAuditScope = false } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 's5-15-host-'));
  tempDirs.push(dataDir);
  const storage = createStorageService({ baseDir: dataDir, dataLocalDir: dataDir });
  storages.push(storage);
  const { host, settings } = await createBackupHost({
    dataDir,
    secrets: true,
    storageFactory: () => storage,
  });
  hosts.push(host);
  const publication = createPublication();
  (host.ctx.secrets as unknown as { publication: CryptoPublication }).publication = publication;
  const dataSpace = new DataSpaceManager(host.app.dataDir, publication);
  dataSpace.ensureLayout();
  host.ctx.provide('dataSpace', dataSpace);
  await installSyncService(host);
  const source = mkdtempSync(join(tmpdir(), 's5-15-target-'));
  tempDirs.push(source);
  seedCoreDbsInSlot(source, 'RESTORED_TARGET');
  createSentinelDb(join(source, 'databases', 'audit.db'), 'RESTORED_AUDIT');
  const { manifest, files } = buildFullSnapshot('target-snapshot', source);
  if (legacyAuditScope) {
    manifest.coverage!.domains.audit!.restore_scope = 'application_data';
    // Reproduce the original v3 registry, before Anki media gained its own asset root.
    const media = 'asset-root:anki_media';
    delete manifest.coverage!.domains[media];
    manifest.required_components = manifest.required_components.filter(id => id !== media);
    manifest.included_components = manifest.included_components.filter(id => id !== media);
  }
  writeBackup(hostBackupRoot(host), manifest, files);
  return { host, publication, dataSpace, storage, settings };
}

describe('S5-15 pre-restore safety snapshot creation, visibility, and rollback', () => {
  it.for(['missing', 'empty', 'low-space'] as const)('keeps both slots intact when preflight detects %s', async (reason, { signal }) => {
    const { host, dataSpace } = await createRestoreHost({ legacyAuditScope: true });
    seedCoreDbsInSlot(dataSpace.activeDir(), 'CURRENT');
    const previous = join(dataSpace.inactiveDir(), 'previous.txt');
    writeFileSync(previous, 'survivor');
    const root = hostBackupRoot(host);
    const manifest = findBackup(root, 'target-snapshot');
    const args = { backupId: manifest.backup_id };
    const dir = join(root, args.backupId);
    const path = join(dir, 'chat_v2.db');
    const freeSpace = reason === 'low-space' ? vi.spyOn(backupCommon, 'getAvailableDiskSpace').mockReturnValue(1) : null;
    try {
      if (reason === 'missing') {
        renameSync(path, join(dir, 'unavailable.db'));
      } else if (reason === 'empty') {
        // SQLite integrity_check reports "ok" for a zero-byte file, even without a header.
        writeFileSync(path, '');
        const chat = manifest.files.find(file => file.database_id === 'chat_v2')!;
        chat.size = 0;
        chat.sha256 = sha256File(path, 0);
        updateCoverage(manifest, 'database:chat_v2', 'complete', [chat.path]);
        saveManifest(join(dir, 'manifest.json'), manifest);
      } else {
        expect(await host.invoke('data_governance_check_disk_space_for_restore', args))
          .toMatchObject({ has_enough_space: false, available_bytes: 1 });
      }
      const backups = await host.invoke<Array<{ path: string; restorable: boolean }>>('data_governance_get_backup_list');
      const verification = await host.invoke('data_governance_verify_backup', args);
      const { job_id } = await host.invoke<{ job_id: string }>('data_governance_restore_backup', args);
      const job = await waitForJob(host, job_id, signal);
      expect(job.status, String(job.message)).toBe('failed');
      expect(job.message).toContain(reason === 'low-space' ? '磁盘空间不足' : 'chat_v2');
      expect(backups.find(item => item.path === args.backupId)?.restorable).toBe(reason === 'low-space');
      expect(verification).toMatchObject({ is_valid: reason === 'low-space' });
      expect(readSentinelMarker(join(dataSpace.activeDir(), 'chat_v2.db'))).toBe('chat_v2:CURRENT');
      expect(readFileSync(previous, 'utf8')).toBe('survivor');
      expect(dataSpace.restoreCutoverPending()).toBeNull();
    } finally {
      freeSpace?.mockRestore();
    }
  });

  it('does not publish a full backup when a core database was truncated to zero bytes', async ({ signal }) => {
    const { host, dataSpace } = await createRestoreHost();
    seedCoreDbsInSlot(dataSpace.activeDir(), 'CURRENT');
    writeFileSync(join(dataSpace.activeDir(), 'chat_v2.db'), '');
    const { job_id } = await host.invoke<{ job_id: string }>('data_governance_run_backup', { includeAssets: true });
    const job = await waitForJob(host, job_id, signal);
    expect(job.status, String(job.message)).toBe('failed');
    expect(job.message).toContain('chat_v2');
    expect(await host.invoke('data_governance_get_backup_list')).toEqual([expect.objectContaining({ path: 'target-snapshot' })]);
  });

  it('keeps a committed restore locked and restartable if staging cleanup fails', async ({ signal }) => {
    const { host, dataSpace, publication } = await createRestoreHost();
    seedCoreDbsInSlot(dataSpace.activeDir(), 'CURRENT');
    const root = hostBackupRoot(host);
    const manifest = findBackup(root, 'target-snapshot');
    const dir = join(root, manifest.backup_id);
    const key = 'crypto/.master_key';
    mkdirSync(join(dir, 'crypto'));
    writeFileSync(join(dir, key), Buffer.alloc(32, 1).toString('base64'));
    const size = readFileSync(join(dir, key)).length;
    manifest.files.push({ path: key, size, sha256: sha256File(join(dir, key), size) });
    manifest.key_policy = 'included_local';
    updateCoverage(manifest, 'crypto', 'complete', [key]);
    markFull(manifest);
    saveManifest(join(dir, 'manifest.json'), manifest);

    const remove = fs.rmSync;
    let interrupted = false;
    const cleanup = vi.spyOn(fs, 'rmSync').mockImplementation((path, options) => {
      if (String(path).startsWith(join(host.app.dataDir, 'crypto-restore-staging-')) && dataSpace.restoreCutoverPending()) {
        interrupted = true;
        throw Object.assign(new Error('staging busy'), { code: 'EBUSY' });
      }
      remove(path, options);
    });
    syncBuiltinESMExports();
    try {
      const { job_id } = await host.invoke<{ job_id: string }>('data_governance_restore_backup', { backupId: manifest.backup_id });
      const job = await waitForJob(host, job_id, signal);
      expect(interrupted, String(job.message)).toBe(true);
      expect(dataSpace.restoreCutoverPending()).toMatchObject({ backup_id: manifest.backup_id, target_slot: 'slotB' });
      expect(job.status, String(job.message)).toBe('completed');
      expect(job.result).toMatchObject({ requires_restart: true });
      expect(await host.invoke('data_governance_get_maintenance_status')).toMatchObject({ is_in_maintenance_mode: true });
      const restarted = new DataSpaceManager(host.app.dataDir, publication);
      await restarted.initializeOnStart();
      expect(readSentinelMarker(join(restarted.activeDir(), 'chat_v2.db'))).toBe('chat_v2:RESTORED_TARGET');
      expect(existsSync(join(restarted.activeDir(), '.restore_activation_pending.json'))).toBe(true);
    } finally {
      cleanup.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('rejects a future schema hidden by old metadata before clearing any candidate files', async ({ signal }) => {
    const { host, dataSpace } = await createRestoreHost();
    const root = hostBackupRoot(host);
    const manifest = findBackup(root, 'target-snapshot');
    const dir = join(root, manifest.backup_id);
    const path = join(dir, 'mistakes.db');
    const conn = new Connection(path, { label: 'future-schema', profile: PROFILES.plain });
    try {
      conn.exec('CREATE TABLE refinery_schema_history(version INTEGER PRIMARY KEY); INSERT INTO refinery_schema_history VALUES(29990101)');
    } finally { conn.close(); }
    const record = manifest.files.find(file => file.database_id === 'mistakes')!;
    record.size = readFileSync(path).length;
    record.sha256 = sha256File(path, record.size);
    updateCoverage(manifest, 'database:mistakes', 'complete', [record.path]);
    manifest.schema_versions.mistakes = 20260130;
    saveManifest(join(dir, 'manifest.json'), manifest);
    const survivor = join(dataSpace.inactiveDir(), 'keep.txt');
    writeFileSync(survivor, 'keep');
    const { job_id } = await host.invoke<{ job_id: string }>('data_governance_restore_backup', { backupId: manifest.backup_id });
    const job = await waitForJob(host, job_id, signal);
    expect(job.status).toBe('failed');
    expect(job.error ?? job.message).toContain('29990101');
    expect(readFileSync(survivor, 'utf8')).toBe('keep');
    expect(dataSpace.restoreCutoverPending()).toBeNull();
  });

  it.for(['current history', 'uppercase history', 'uppercase future history'] as const)(
    'checks session compatibility before switching slots with %s', async (variant, { signal }) => {
      const { host, dataSpace, storage, publication } = await createRestoreHost();
      expect((await storage.migrations.runAll()).success).toBe(true);
      const live = storage.database('chat_v2');
      const now = '2026-01-01T00:00:00Z';
      createSessionWithConn(live, { id: 'session', title: 'BACKUP', mode: 'chat', persistStatus: 'active',
        titleLocked: false, createdAt: now, updatedAt: now });
      const backupRoot = hostBackupRoot(host);
      const manifest = await createBackup({ ctx: host.ctx, backupRoot, baseDir: host.app.dataDir, activeDir: dataSpace.activeDir() },
        { includeAssets: true, requireFull: true });
      live.exec("UPDATE chat_v2_sessions SET title='LOCAL' WHERE id='session'");
      const dir = join(backupRoot, manifest.backup_id);
      const file = manifest.files.find(item => item.database_id === 'chat_v2')!;
      const path = join(dir, file.path);
      const archived = storage.openFile(path, { mustExist: true });
      try {
        // An older backup may have complete migration history but no prior schema fingerprint.
        archived.exec('DELETE FROM __governance_schema_fingerprints');
        if (variant !== 'current history') {
          archived.exec(`ALTER TABLE refinery_schema_history RENAME TO history_tmp;
            ALTER TABLE history_tmp RENAME TO REFINERY_SCHEMA_HISTORY`);
          if (variant === 'uppercase future history') archived.exec(`INSERT INTO refinery_schema_history
            (version, name, applied_on, checksum) VALUES (29990101, 'future', '2026-01-01T00:00:00Z', '1')`);
        }
      } finally { storage.close(archived); }
      file.size = readFileSync(path).length;
      file.sha256 = sha256File(path, file.size);
      updateCoverage(manifest, 'database:chat_v2', 'complete', [file.path]);
      saveManifest(join(dir, 'manifest.json'), manifest);
      const previous = join(dataSpace.inactiveDir(), 'previous.txt');
      writeFileSync(previous, 'keep');
      const valid = variant === 'current history' || variant === 'uppercase history';
      const { job_id } = await host.invoke<{ job_id: string }>('data_governance_restore_backup', { backupId: manifest.backup_id });
      const job = await waitForJob(host, job_id, signal);
      expect.soft(job.status, String(job.error ?? job.message)).toBe(valid ? 'completed' : 'failed');
      if (!valid) expect.soft(dataSpace.restoreCutoverPending()).toBeNull();
      if (variant === 'uppercase future history') expect.soft(existsSync(previous)).toBe(true);
      const restarted = new DataSpaceManager(host.app.dataDir, publication);
      await restarted.initializeOnStart();
      expect.soft(restarted.activeSlot()).toBe(valid ? 'slotB' : 'slotA');
      const active = storage.openFile(join(restarted.activeDir(), 'chat_v2.db'), { mustExist: true });
      try { expect(listSessionsWithConn(active, null, null, 10, 0)).toMatchObject([{ title: valid ? 'BACKUP' : 'LOCAL' }]); }
      finally { storage.close(active); }
    });

  it('restores files carried in the historical manifest file list into the live asset roots', async ({ signal }) => {
    const { host, dataSpace } = await createRestoreHost({ legacyAuditScope: true });
    const root = hostBackupRoot(host);
    const manifest = findBackup(root, 'target-snapshot');
    const dir = join(root, manifest.backup_id);
    for (const [domain, path] of [
      ['asset-root:documents', 'assets/documents/手写.pdf'],
      ['asset-root:workspaces', 'workspaces/notes/课堂.md'],
    ] as const) {
      const source = join(dir, path);
      mkdirSync(dirname(source), { recursive: true });
      writeFileSync(source, path);
      const size = readFileSync(source).length;
      manifest.files.push({ path, size, sha256: sha256File(source, size).toUpperCase() });
      updateCoverage(manifest, domain, 'complete', [path]);
    }
    saveManifest(join(dir, 'manifest.json'), manifest);
    const { job_id } = await host.invoke<{ job_id: string }>('data_governance_restore_backup', { backupId: manifest.backup_id });
    const job = await waitForJob(host, job_id, signal);
    expect(job.status, String(job.error ?? job.message ?? '')).toBe('completed');
    const target = dataSpace.inactiveDir();
    expect(readFileSync(join(target, 'documents', '手写.pdf'), 'utf8')).toBe('assets/documents/手写.pdf');
    expect(readFileSync(join(target, 'workspaces', 'notes', '课堂.md'), 'utf8')).toBe('workspaces/notes/课堂.md');
    expect(existsSync(join(target, 'assets', 'documents', '手写.pdf'))).toBe(false);
  });

  it('restores an automatic local snapshot, including an attachment, after the active data has changed', async ({ signal }) => {
    const { host, dataSpace, storage, settings, publication } = await createRestoreHost();
    seedCoreDbsInSlot(dataSpace.activeDir(), 'AUTOMATIC');
    const safePrefs = {
      'dstu-theme-mode': 'dark', essay_draft_device_a: 'Keep this draft', 'dstu-skill-defaults': '["reading"]',
    };
    const unsafePrefs = {
      ...safePrefs, 'deep-student.skill-trust-overrides': 'foreign trust', 'dstu-auto-sync': 'true',
      'chat-v2:default-permission-preset': 'foreign-permission', 'dstu-default-permission-preset': 'legacy-permission',
    };
    writeFileSync(join(dataSpace.activeDir(), 'webview_settings.json'), JSON.stringify(unsafePrefs));
    const source = new Connection(join(dataSpace.activeDir(), 'mistakes.db'), {
      label: 'legacy-device-settings', profile: PROFILES.plain,
    });
    try {
      source.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
      for (const [key, value] of Object.entries({
        'backup.config': JSON.stringify({ backupDirectory: 'old-machine', autoBackupEnabled: true }),
        'backup.auto_backup_status': 'stale', 'backup.last_auto_backup_time': 'stale',
        'cloud_storage.config.safe_v1': 'foreign-cloud-endpoint',
        'sync.include_skills': 'true', 'sync.include_plugins': 'false', 'sync.merge_strategy': 'use_cloud',
        'data_governance.pending_full_snapshot_push': 'stale', 'data_governance.last_sync_at': 'stale',
        'internal.sync.last_instance': 'source-only',
        'chat-v2:default-permission-preset': 'foreign-permission', 'dstu-default-permission-preset': 'legacy-permission',
        'skill.ui.trust_overrides': 'foreign trust', 'skill.ui.enable_overrides': 'foreign enable',
        'skill.ui.favorites': 'user choice', 'webview.localstorage.backup': JSON.stringify(unsafePrefs),
      })) source.run("INSERT OR REPLACE INTO settings VALUES (?, ?, datetime('now'))", [key, value]);
    } finally { source.close(); }
    const document = join('documents', '课堂笔记.pdf');
    const cardAudio = join('anki_media', '听力.mp3');
    const exercise = join('workspaces', 'notes', '课程练习.db');
    mkdirSync(dirname(join(dataSpace.activeDir(), exercise)), { recursive: true });
    writeFileSync(join(dataSpace.activeDir(), exercise), 'course material');
    createSentinelDb(join(dataSpace.activeDir(), 'workspaces', 'ws_class.db'), 'workspace');
    mkdirSync(join(dataSpace.activeDir(), 'anki_media'));
    writeFileSync(join(dataSpace.activeDir(), cardAudio), 'card audio');
    mkdirSync(join(dataSpace.activeDir(), 'documents'), { recursive: true });
    writeFileSync(join(dataSpace.activeDir(), document), 'original PDF');
    mkdirSync(join(host.app.dataDir, 'external'));
    settings.set('sync.include_plugins', 'true');
    settings.set('sync.merge_strategy', 'manual');
    settings.set('backup.config', JSON.stringify({
      backupDirectory: join(host.app.dataDir, 'external'), autoBackupEnabled: true,
      autoBackupIntervalHours: 24, maxBackupCount: 1, slimBackup: false,
    }));
    const tasks: Promise<unknown>[] = [];
    host.ctx.provide('backgroundTasks', {
      get size() { return tasks.length; },
      spawn<T>(task: () => Promise<T>) {
        const result = task();
        tasks.push(result);
        return result;
      },
      async shutdown() {},
    });
    const scheduler = createAutoBackupScheduler({
      ctx: host.ctx, jobs: host.ctx.backup.jobs, operations: new Operations({ ctx: host.ctx }),
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      scheduler.start();
      await vi.advanceTimersByTimeAsync(AUTO_BACKUP_INITIAL_DELAY_MS);
      await Promise.all(tasks);
    } finally {
      scheduler.stop();
      vi.useRealTimers();
    }
    const backups = await host.invoke<Array<{ path: string; restorable: boolean }>>('data_governance_get_backup_list', {});
    const automatic = backups.find(b => b.path.endsWith('_auto'));
    expect(automatic, settings.get('backup.auto_backup_status')).toMatchObject({ restorable: true });
    seedCoreDbsInSlot(dataSpace.activeDir(), 'MODIFIED');
    writeFileSync(join(dataSpace.activeDir(), document), 'modified PDF');
    writeFileSync(join(dataSpace.activeDir(), cardAudio), 'modified audio');
    const { job_id } = await host.invoke<{ job_id: string }>('data_governance_restore_backup', { backupId: automatic!.path });
    const job = await waitForJob(host, job_id, signal);
    expect(job.status, String(job.message ?? job.error ?? '')).toBe('completed');
    expect(job.result).toMatchObject({ stats: { pre_restore_restorable: true, auto_backup_paused: true, local_cloud_preserved: false, cloud_setup_required: true } });
    expect(job.message).toContain('自动备份已暂停');
    expect(job.message).toContain('重新配置本机云连接');
    const appData = host.app.dataDir;
    await host.dispose();
    hosts.splice(hosts.indexOf(host), 1);
    storage.dispose();
    const restarted = new DataSpaceManager(appData, publication);
    await restarted.initializeOnStart();
    expect(restarted.activeSlot()).toBe('slotB');
    expect(readSentinelMarker(join(restarted.activeDir(), 'mistakes.db'))).toBe('mistakes:AUTOMATIC');
    expect(JSON.parse(readFileSync(join(restarted.activeDir(), 'webview_settings.json'), 'utf8'))).toEqual(safePrefs);
    const restored = new Connection(join(restarted.activeDir(), 'mistakes.db'), {
      label: 'inspect-restored-settings', profile: PROFILES.plain, mustExist: true,
    });
    try {
      const value = (key: string) => restored.pluck<string>('SELECT value FROM settings WHERE key = ?', [key]);
      expect(JSON.parse(value('backup.config')!)).toMatchObject({
        backupDirectory: join(appData, 'external'), autoBackupEnabled: false,
        autoBackupIntervalHours: 24, maxBackupCount: 1,
      });
      for (const key of ['backup.auto_backup_status', 'backup.last_auto_backup_time', 'data_governance.pending_full_snapshot_push',
        'chat-v2:default-permission-preset', 'dstu-default-permission-preset',
        'data_governance.last_sync_at', 'internal.sync.last_instance', 'skill.ui.trust_overrides', 'skill.ui.enable_overrides', 'cloud_storage.config.safe_v1']) {
        expect(value(key), key).toBeUndefined();
      }
      expect(value('skill.ui.favorites')).toBe('user choice');
      expect(value('sync.include_plugins')).toBe('true');
      expect(value('sync.include_skills')).toBe('false');
      expect(value('sync.merge_strategy')).toBe('manual');
      expect(JSON.parse(value('webview.localstorage.backup')!)).toEqual(safePrefs);
    } finally { restored.close(); }
    expect(readFileSync(join(restarted.activeDir(), document), 'utf8')).toBe('original PDF');
    expect(readFileSync(join(restarted.activeDir(), cardAudio), 'utf8')).toBe('card audio');
    expect(readFileSync(join(restarted.activeDir(), exercise), 'utf8')).toBe('course material');
    expect(readSentinelMarker(join(restarted.activeDir(), 'workspaces', 'ws_class.db'))).toBe('workspace');
    expect(readFileSync(join(restarted.inactiveDir(), cardAudio), 'utf8')).toBe('modified audio');
    expect(readFileSync(join(restarted.inactiveDir(), document), 'utf8')).toBe('modified PDF');
    expect(findBackup(join(appData, 'recovery', 'backups'), automatic!.path).snapshot_kind).toBe('full');
  });

  it('can repair a slot with an already missing VFS attachment and labels its surviving data as partial', async ({ signal }) => {
    const { host, dataSpace, storage } = await createRestoreHost();
    seedCoreDbsInSlot(dataSpace.activeDir(), 'DAMAGED');
    storage.database('vfs').exec(`
      CREATE TABLE files(blob_hash TEXT);
      CREATE TABLE blobs(hash TEXT, relative_path TEXT, size INTEGER, ref_count INTEGER);
      INSERT INTO blobs VALUES('${'a'.repeat(64)}', 'lost.pdf', 123, 1);
    `);
    const { job_id } = await host.invoke<{ job_id: string }>('data_governance_restore_backup', { backupId: 'target-snapshot' });
    const job = await waitForJob(host, job_id, signal);
    expect(job.status, String(job.message ?? job.error ?? '')).toBe('completed');
    expect(job.result).toMatchObject({ stats: { pre_restore_restorable: false } });
    expect(job.message).toMatch(/仅归档了可读数据|only contains recoverable data/);
    const safetyId = (job.result as { stats: { pre_restore_backup_id: string } }).stats.pre_restore_backup_id;
    const root = hostBackupRoot(host);
    const safety = findBackup(root, safetyId);
    expect(safety.snapshot_kind).toBe('partial_overlay');
    expect(safety.coverage!.domains['asset-root:vfs_blobs']).toMatchObject({ status: 'failed', detail: expect.stringContaining('lost.pdf') });
    expect(readSentinelMarker(join(root, safetyId, 'vfs.db'))).toBe('vfs:DAMAGED');
    expect(readSentinelMarker(join(dataSpace.inactiveDir(), 'databases', 'vfs.db'))).toBe('vfs:RESTORED_TARGET');
  });

  it('keeps the pre-restore snapshot while the target slot awaits activation', async ({ signal }) => {
    const { host, dataSpace } = await createRestoreHost();
    seedCoreDbsInSlot(dataSpace.activeDir(), 'CURRENT');
    const { job_id } = await host.invoke<{ job_id: string }>('data_governance_restore_backup', { backupId: 'target-snapshot' });
    const job = await waitForJob(host, job_id, signal);
    expect(job.status, String(job.message ?? job.error ?? '')).toBe('completed');
    const backupId = (job.result as { stats: { pre_restore_backup_id: string } }).stats.pre_restore_backup_id;
    expect(backupId).toMatch(/_pre_restore$/);
    const pending = dataSpace.restoreCutoverPending();
    expect(pending).not.toBeNull();
    expect(await host.invoke('data_governance_get_maintenance_status')).toMatchObject({
      is_in_maintenance_mode: true, current_operation: null,
    });
    const marker = join(dataSpace.inactiveDir(), '.restore_activation_pending.json');
    const bytes = readFileSync(marker);
    await expect(host.invoke('data_governance_delete_backup', { backupId })).rejects.toThrow('恢复尚未激活');
    expect(readSentinelMarker(join(hostBackupRoot(host), backupId, 'vfs.db'))).toBe('vfs:CURRENT');
    expect(readFileSync(marker)).toEqual(bytes);
    expect(dataSpace.restoreCutoverPending()).toEqual(pending);
  });

  it('cancellation at the safety snapshot preserves the active databases and releases maintenance', async ({ signal }) => {
    const { host, dataSpace, storage } = await createRestoreHost();
    seedCoreDbsInSlot(dataSpace.activeDir(), 'CURRENT');
    let accepted = false;
    host.ctx.backendEvents.listen('backup-job-progress', payload => {
      const event = payload as { job_id: string; phase: string; progress: number };
      if (event.phase === 'checkpoint' && event.progress === 94) {
        accepted = host.ctx.backup.jobs.requestCancel(event.job_id);
      }
    });
    const { job_id } = await host.invoke<{ job_id: string }>('data_governance_restore_backup', { backupId: 'target-snapshot' });
    const job = await waitForJob(host, job_id, signal);
    expect(accepted).toBe(true);
    expect(job.status).toBe('cancelled');
    expect(dataSpace.restoreCutoverPending()).toBeNull();
    expect(existsSync(join(dataSpace.inactiveDir(), '.restore_activation_pending.json'))).toBe(false);
    expect(storage.database('vfs').pluck('SELECT label FROM sentinel WHERE id=1')).toBe('vfs:CURRENT');
  });

  it('creates a verified restorable pre_restore safety snapshot before cutover, keeps it visible in backup list after cutover, and rolls back cleanly', async ({ signal }) => {
    const { host, publication, dataSpace, storage } = await createRestoreHost({ legacyAuditScope: true });
    const appData = host.app.dataDir;

    // 1. Seed current active slot (slotA) with BEFORE_RESTORE data
    const slotADir = dataSpace.slotDir('slotA');
    const slotBDir = dataSpace.slotDir('slotB');
    seedCoreDbsInSlot(slotADir, 'BEFORE_RESTORE');
    const legacyAudit = join(appData, 'databases', 'audit.db');
    createSentinelDb(legacyAudit, 'LEGACY_AUDIT');
    const audit = host.ctx.storage.database('audit');
    expect(audit.path).toBe(join(slotADir, 'databases', 'audit.db'));
    audit.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
    initAuditTable(audit);
    saveAuditLog(audit, newAuditLog({ type: 'Maintenance', action: 'probe' }, 's5-15/before'));
    expect(existsSync(`${audit.path}-wal`)).toBe(true);
    const expectedAuditRows = auditProbeRows(audit);
    expect(expectedAuditRows).toHaveLength(1);

    // Keep a WAL reader open across the normal backup to exercise the online snapshot path.
    const reader = new Connection(audit.path, { label: 'audit-reader', profile: { readonly: true }, mustExist: true });
    try {
      reader.exec('BEGIN');
      expect(auditProbeRows(reader)).toEqual(expectedAuditRows);
      const { job_id } = await host.invoke<{ job_id: string }>('data_governance_run_backup', { includeAssets: false });
      const backupJob = await waitForJob(host, job_id, signal);
      expect(backupJob.status, String(backupJob.error ?? backupJob.message ?? '')).toBe('completed');
      const backupId = (backupJob.result as { output_path: string }).output_path;
      expect(backupJob.result).toMatchObject({ success: true });
      expect(readArchivedAudit(hostBackupRoot(host), backupId)).toEqual(expectedAuditRows);
    } finally { reader.close(); }

    // 3. Execute restore of target-snapshot -> must automatically create pre-restore safety snapshot
    const started = await host.invoke('data_governance_restore_backup', {
      backupId: 'target-snapshot',
    }) as { job_id: string };
    const job = await waitForJob(host, started.job_id, signal);
    expect(job.status, String(job.message ?? job.error ?? '')).toBe('completed');
    const stats = (job.result as { stats?: Record<string, unknown> } | null)?.stats;
    const preRestoreId = stats?.pre_restore_backup_id as string | undefined;
    expect(preRestoreId).toBeTruthy();
    expect(preRestoreId).toMatch(/_pre_restore$/);

    // Verify target snapshot landed in inactive slotB
    expect(readSentinelMarker(join(slotBDir, 'databases', 'vfs.db'))).toBe('vfs:RESTORED_TARGET');
    expect(readSentinelMarker(join(slotBDir, 'databases', 'audit.db'))).toBe('RESTORED_AUDIT');
    expect(readSentinelMarker(legacyAudit)).toBe('LEGACY_AUDIT');
    expect(readArchivedAudit(hostBackupRoot(host), preRestoreId!)).toEqual(expectedAuditRows);

    audit.run("UPDATE __audit_log SET target = 's5-15/modified' WHERE target = 's5-15/before'");
    expect(auditProbeRows(audit)).not.toEqual(expectedAuditRows);

    // 4. Backup list immediately shows the pre-restore safety snapshot as a restorable full snapshot
    const backupsBeforeRestart = await host.invoke<Array<{
      path: string;
      backup_type: string;
      restorable: boolean;
    }>>('data_governance_get_backup_list', {});
    const safetyEntry = backupsBeforeRestart.find(b => b.path === preRestoreId);
    expect(safetyEntry).toMatchObject({
      path: preRestoreId,
      backup_type: 'full',
      restorable: true,
    });
    await host.dispose();
    hosts.splice(hosts.indexOf(host), 1);
    storage.dispose();

    // 5. Simulate real app restart & startup slot cutover completion: slotB becomes active!
    const restartedDataSpace = new DataSpaceManager(appData, publication);
    await restartedDataSpace.initializeOnStart();
    expect(restartedDataSpace.activeSlot()).toBe('slotB');
    restartedDataSpace.markRestoreActivationCommitted(slotBDir, 'target-snapshot');
    expect(restartedDataSpace.completeRestoreCutover(slotBDir)).toBe(true);

    // Start a fresh host pointing at the same appData directory (now active on slotB)
    const restarted = await createBackupHost({
      dataDir: appData,
      secrets: true,
      storageFactory: () => {
        const storage = createStorageService({ baseDir: appData, dataLocalDir: appData });
        storages.push(storage);
        return storage;
      },
    });
    hosts.push(restarted.host);
    restarted.host.ctx.provide('dataSpace', restartedDataSpace);
    (restarted.host.ctx.secrets as unknown as { publication: CryptoPublication }).publication = publication;
    await installSyncService(restarted.host);
    const restartedAudit = restarted.host.ctx.storage.database('audit');
    expect(restartedAudit.path).toBe(join(slotBDir, 'databases', 'audit.db'));
    expect(restartedAudit.pluck('SELECT label FROM sentinel WHERE id = 1')).toBe('RESTORED_AUDIT');

    // Pre-restore safety snapshot is STILL visible after cutover/restart!
    const backupsAfterRestart = await restarted.host.invoke<Array<{
      path: string;
      backup_type: string;
      restorable: boolean;
    }>>('data_governance_get_backup_list', {});
    expect(backupsAfterRestart.some(b => b.path === preRestoreId && b.restorable)).toBe(true);

    // 6. Roll back by restoring the pre-restore safety snapshot -> slotA receives original BEFORE_RESTORE data!
    const rollbackStart = await restarted.host.invoke('data_governance_restore_backup', {
      backupId: preRestoreId,
    }) as { job_id: string };
    const rollbackJob = await waitForJob(restarted.host, rollbackStart.job_id, signal);
    expect(rollbackJob.status, String(rollbackJob.message ?? rollbackJob.error ?? '')).toBe('completed');
    expect(restartedDataSpace.restoreCutoverPending()).toMatchObject({
      target_slot: 'slotA',
      backup_id: preRestoreId,
    });
    expect(readSentinelMarker(join(slotADir, 'databases', 'vfs.db'))).toBe('vfs:BEFORE_RESTORE');
    expect(readSentinelMarker(join(slotADir, 'mistakes.db'))).toBe('mistakes:BEFORE_RESTORE');
    const rolledBackSpace = new DataSpaceManager(appData, publication);
    await rolledBackSpace.initializeOnStart();
    expect(rolledBackSpace.activeSlot()).toBe('slotA');
    const rolledBackStorage = createStorageService({ baseDir: appData, dataLocalDir: appData });
    storages.push(rolledBackStorage);
    const rolledBackAudit = rolledBackStorage.database('audit');
    expect(rolledBackAudit.path).toBe(join(slotADir, 'databases', 'audit.db'));
    expect(auditProbeRows(rolledBackAudit)).toEqual(expectedAuditRows);
    expect(readSentinelMarker(legacyAudit)).toBe('LEGACY_AUDIT');
  }, 60_000);

  it.for(['damaged', 'assets-only', 'audit-only', 'legacy-audit-only', 'empty'] as const)('protects surviving data before switching a %s active slot', async (kind, { signal }) => {
    const { host, dataSpace, storage } = await createRestoreHost();
    const slot = dataSpace.slotDir('slotA');
    // Reproduce a missing slot database after the plugin has initialized its audit table.
    storage.dispose();
    renameSync(join(slot, 'databases', 'audit.db'), join(host.app.dataDir, 'initialized-slot-audit.db'));
    mkdirSync(join(slot, 'documents'), { recursive: true });
    if (kind === 'damaged') createSentinelDb(join(slot, 'chat_v2.db'), 'surviving chat');
    const hasDocuments = kind === 'damaged' || kind === 'assets-only';
    if (hasDocuments) writeFileSync(join(slot, 'documents', 'surviving.txt'), 'surviving document');
    const legacyAudit = join(host.app.dataDir, 'databases', 'audit.db');
    if (kind === 'audit-only') createSentinelDb(join(slot, 'databases', 'audit.db'), 'surviving slot audit');
    if (kind === 'legacy-audit-only') createSentinelDb(legacyAudit, 'surviving legacy audit');

    const { job_id: jobId } = await host.invoke<{ job_id: string }>('data_governance_restore_backup', { backupId: 'target-snapshot' });
    const job = await waitForJob(host, jobId, signal);
    expect(job.status, String(job.message ?? job.error ?? '')).toBe('completed');
    expect(dataSpace.restoreCutoverPending()).toMatchObject({ target_slot: 'slotB', backup_id: 'target-snapshot' });
    const safetyId = (job.result as { stats: { pre_restore_backup_id: string | null } }).stats.pre_restore_backup_id;
    if (kind === 'empty') {
      expect(safetyId).toBeNull();
      return;
    }
    expect(safetyId).toMatch(/_pre_restore$/);
    const root = hostBackupRoot(host);
    const safety = findBackup(root, safetyId!);
    expect(safety).toMatchObject({ snapshot_kind: 'partial_overlay' });
    expect(await verifyWithAssets(host.ctx, root, safety)).toMatchObject({ isValid: true });
    expect(safety.files.filter(file => file.database_id).map(file => file.database_id)).toEqual(kind === 'damaged' ? ['chat_v2'] : []);
    if (kind === 'damaged') expect(readSentinelMarker(join(root, safetyId!, 'chat_v2.db'))).toBe('surviving chat');
    if (hasDocuments) expect(readFileSync(join(root, safetyId!, 'assets', 'documents', 'surviving.txt'), 'utf8')).toBe('surviving document');
    if (kind === 'audit-only' || kind === 'legacy-audit-only') {
      const marker = kind === 'audit-only' ? 'surviving slot audit' : 'surviving legacy audit';
      expect(safety.files.map(file => file.path)).toEqual(['databases/audit.db']);
      expect(readSentinelMarker(join(root, safetyId!, 'databases', 'audit.db'))).toBe(marker);
      expect(readSentinelMarker(join(dataSpace.slotDir('slotB'), 'databases', 'audit.db'))).toBe('RESTORED_AUDIT');
      if (kind === 'legacy-audit-only') expect(readSentinelMarker(legacyAudit)).toBe(marker);
    }
  });
});

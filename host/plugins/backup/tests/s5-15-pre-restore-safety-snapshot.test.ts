import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestHost } from '../../../kernel/testing.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { Connection } from '../../../platform/storage/connection.ts';
import { PROFILES } from '../../../platform/storage/profiles.ts';
import { DataSpaceManager } from '../../../platform/storage/data-space.ts';
import { createStorageService, type StorageServiceImpl } from '../../../platform/storage/service.ts';
import type { CryptoPublication, CryptoPublicationJournal } from '../../../platform/secrets/api.ts';
import {
  markFull, newManifest, persistentDomainRegistry, sha256File, updateCoverage, type BackupManifest,
} from '../src/manifest.ts';
import {
  createBackupHost, hostBackupRoot, installSyncService, waitForJob, writeBackup,
} from './helpers.ts';
import { findBackup, verifyWithAssets } from '../src/backup-manager.ts';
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
  const { host } = await createBackupHost({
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
  if (legacyAuditScope) manifest.coverage!.domains.audit!.restore_scope = 'application_data';
  writeBackup(hostBackupRoot(host), manifest, files);
  return { host, publication, dataSpace, storage };
}

describe('S5-15 pre-restore safety snapshot creation, visibility, and rollback', () => {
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

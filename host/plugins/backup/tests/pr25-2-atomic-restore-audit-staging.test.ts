import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { TestHost } from '../../../kernel/testing.ts';
import { Connection } from '../../../platform/storage/connection.ts';
import { PROFILES } from '../../../platform/storage/profiles.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { createPaths } from '../../../platform/paths/index.ts';
import { createSecretsService } from '../../../platform/secrets/index.ts';
import { DataSpaceManager } from '../../../platform/storage/data-space.ts';
import {
  markFull,
  newManifest,
  persistentDomainRegistry,
  updateCoverage,
  type BackupManifest,
} from '../src/manifest.ts';
import * as restorePlan from '../src/restore-plan.ts';
import { RESTORE_AUDIT_STAGING_DIR_NAME } from '../src/restore-plan.ts';
import { createBackupHost, hostBackupRoot, installSyncService, sha256, waitForJob, writeBackup } from './helpers.ts';

const tempDirs: string[] = [];
const hosts: TestHost[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const host of hosts.splice(0)) await host.dispose();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const LIVE_AUDIT_MARKER = 'live-active-audit-marker-untouched';
const BACKUP_AUDIT_MARKER = 'backup-snapshot-audit-marker';
const LIVE_MASTER_KEY = Buffer.alloc(32, 0x11).toString('base64');
const LIVE_KEY_SEED = '11'.repeat(32);
const BACKUP_MASTER_KEY = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=';
const BACKUP_KEY_SEED = 'bb'.repeat(32);
const DB_MARKER = 'pr25-2-db-marker';
const WEBVIEW_PAYLOAD = '{"theme":"paper","source":"pr25-2"}';

function createMarkerDb(path: string, marker: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const conn = new Connection(path, { label: basename(path), profile: PROFILES.plain });
  try {
    conn.exec(`
      CREATE TABLE restore_probe (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO restore_probe (value) VALUES ('${marker}');
    `);
  } finally {
    conn.close();
  }
}

function readMarker(path: string): string | null {
  if (!existsSync(path)) return null;
  const conn = new Connection(path, { label: basename(path), profile: PROFILES.plain, mustExist: true });
  try {
    return conn.pluck<string>('SELECT value FROM restore_probe LIMIT 1') ?? null;
  } catch {
    return null;
  } finally {
    conn.close();
  }
}

async function setupRestoreHarness() {
  let storage!: ReturnType<typeof createStorageService>;
  const { host } = await createBackupHost({
    storageFactory: dataDir => {
      storage = createStorageService({ baseDir: dataDir, dataLocalDir: dataDir });
      return storage;
    },
  });
  hosts.push(host);
  host.ctx.effect(() => () => storage.dispose());

  const base = host.app.dataDir;
  const platform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
  const env = {
    HOME: join(base, 'home'),
    USERPROFILE: join(base, 'home'),
    LOCALAPPDATA: base,
    APPDATA: join(base, 'config'),
    XDG_DATA_HOME: base,
    XDG_CONFIG_HOME: join(base, 'config'),
    XDG_CACHE_HOME: join(base, 'cache'),
  };
  const paths = createPaths({ dataDir: base, platform, env });
  const logger = host.ctx.logger('pr25-2-restore');
  const secrets = createSecretsService({
    os: paths.os,
    env,
    keystore: null,
    log: {
      target: 'pr25-2-restore',
      error: logger.error.bind(logger),
      warn: logger.warn.bind(logger),
      info: logger.info.bind(logger),
      debug: logger.debug.bind(logger),
      trace: () => undefined,
    },
  });
  Object.assign(host.ctx.secrets, secrets);
  host.ctx.provide('paths', paths);

  const dataSpace = new DataSpaceManager(base, secrets.publication);
  dataSpace.ensureLayout();
  host.ctx.provide('dataSpace', dataSpace);
  await installSyncService(host);

  // Seed the live keys and active slot's audit database.
  writeFileSync(join(base, '.master_key'), LIVE_MASTER_KEY);
  mkdirSync(join(base, '.secure'), { recursive: true });
  writeFileSync(join(base, '.secure', '.key_seed'), LIVE_KEY_SEED);
  const liveAuditPath = join(dataSpace.slotDir('slotA'), 'databases', 'audit.db');
  createMarkerDb(liveAuditPath, LIVE_AUDIT_MARKER);

  return { host, base, dataSpace, liveAuditPath };
}

function buildRestorableBackup(backupId: string, mutateManifest?: (manifest: BackupManifest) => void): BackupManifest {
  const scratch = temp('pr25-2-backup-src-');
  const manifest = newManifest('0.0.0-test');
  manifest.backup_id = backupId;
  manifest.key_policy = 'included_local';
  for (const spec of persistentDomainRegistry()) updateCoverage(manifest, spec.id, 'absent', []);

  const files: Record<string, Uint8Array> = {};
  for (const id of ['vfs', 'chat_v2', 'mistakes', 'llm_usage'] as const) {
    const rel = `${id}.db`;
    const p = join(scratch, rel);
    createMarkerDb(p, DB_MARKER);
    const bytes = readFileSync(p);
    files[rel] = bytes;
    manifest.files.push({ path: rel, size: bytes.length, sha256: sha256(bytes), database_id: id });
    updateCoverage(manifest, `database:${id}`, 'complete', [rel]);
  }

  const webviewBytes = Buffer.from(WEBVIEW_PAYLOAD);
  files['persistent/webview_settings.json'] = webviewBytes;
  manifest.files.push({ path: 'persistent/webview_settings.json', size: webviewBytes.length, sha256: sha256(webviewBytes) });
  updateCoverage(manifest, 'webview-settings', 'complete', ['persistent/webview_settings.json']);

  const auditPath = join(scratch, 'databases', 'audit.db');
  createMarkerDb(auditPath, BACKUP_AUDIT_MARKER);
  const auditBytes = readFileSync(auditPath);
  files['databases/audit.db'] = auditBytes;
  manifest.files.push({ path: 'databases/audit.db', size: auditBytes.length, sha256: sha256(auditBytes) });
  updateCoverage(manifest, 'audit', 'complete', ['databases/audit.db']);

  const masterBytes = Buffer.from(BACKUP_MASTER_KEY);
  const seedBytes = Buffer.from(BACKUP_KEY_SEED);
  files['crypto/.master_key'] = masterBytes;
  files['crypto/.secure/.key_seed'] = seedBytes;
  manifest.files.push({ path: 'crypto/.master_key', size: masterBytes.length, sha256: sha256(masterBytes) });
  manifest.files.push({ path: 'crypto/.secure/.key_seed', size: seedBytes.length, sha256: sha256(seedBytes) });
  updateCoverage(manifest, 'crypto', 'complete', ['crypto/.master_key', 'crypto/.secure/.key_seed']);

  markFull(manifest);
  mutateManifest?.(manifest);
  return Object.assign(manifest, { __files: files }) as BackupManifest;
}

describe('PR-25-2: atomic cutover and candidate-slot audit staging', () => {
  it('does NOT commit cutover, overwrite crypto keys, or touch active audit.db when consumeCompleteDomains fails', async ({ signal }) => {
    const { host, base, dataSpace, liveAuditPath } = await setupRestoreHarness();

    const manifestWithFiles = buildRestorableBackup('pr25-2-fail-consume') as BackupManifest & {
      __files: Record<string, Uint8Array>;
    };
    const files = manifestWithFiles.__files;
    delete (manifestWithFiles as Partial<typeof manifestWithFiles>).__files;
    writeBackup(hostBackupRoot(host), manifestWithFiles, files);

    // Run the REAL consumeCompleteDomains (verifying audit.db is staged into .restore_audit_staging
    // without modifying live audit.db!), then simulate a domain failure in webview-settings.
    const realConsume = restorePlan.consumeCompleteDomains;
    let sawStagedAudit = false;
    vi.spyOn(restorePlan, 'consumeCompleteDomains').mockImplementation(async (...args) => {
      const reports = await realConsume(...args);
      const stagedPath = join(dataSpace.slotDir('slotB'), RESTORE_AUDIT_STAGING_DIR_NAME, 'audit.db');
      sawStagedAudit = existsSync(stagedPath) && readMarker(stagedPath) === BACKUP_AUDIT_MARKER;
      // Live audit.db MUST STILL have LIVE_AUDIT_MARKER right after consumeCompleteDomains!
      expect(readMarker(liveAuditPath)).toBe(LIVE_AUDIT_MARKER);
      return reports.map(report =>
        report.domain_id === 'webview-settings'
          ? { ...report, state: 'failed' as const, detail: 'simulated webview-settings failure' }
          : report,
      );
    });

    const started = await host.invoke<{ job_id: string }>('data_governance_restore_backup', {
      backupId: manifestWithFiles.backup_id,
    });
    const job = await waitForJob(host, started.job_id, signal);

    expect(sawStagedAudit).toBe(true);
    expect(job.status).toBe('failed');
    expect(String(job.error ?? job.message ?? '')).toContain('webview-settings');

    // 1. Slot cutover MUST NOT be committed.
    expect(dataSpace.restoreCutoverPending()).toBeNull();
    expect(dataSpace.activeSlot()).toBe('slotA');

    // 2. Existing crypto keys MUST NOT be overwritten.
    expect(readFileSync(join(base, '.master_key'), 'utf8')).toBe(LIVE_MASTER_KEY);
    expect(readFileSync(join(base, '.secure', '.key_seed'), 'utf8')).toBe(LIVE_KEY_SEED);

    // 3. The active slot keeps its audit records and staging is cleaned up.
    expect(readMarker(liveAuditPath)).toBe(LIVE_AUDIT_MARKER);
    expect(existsSync(join(dataSpace.slotDir('slotB'), RESTORE_AUDIT_STAGING_DIR_NAME))).toBe(false);
  });

  it('does NOT commit cutover, overwrite crypto keys, or touch active audit.db when assertNoUnconsumedCompleteDomains fails', async ({ signal }) => {
    const { host, base, dataSpace, liveAuditPath } = await setupRestoreHarness();

    const manifestWithFiles = buildRestorableBackup('pr25-2-fail-unconsumed') as BackupManifest & {
      __files: Record<string, Uint8Array>;
    };
    const files = manifestWithFiles.__files;
    delete (manifestWithFiles as Partial<typeof manifestWithFiles>).__files;
    writeBackup(hostBackupRoot(host), manifestWithFiles, files);

    // Let real consumeCompleteDomains succeed & stage audit.db, then fail assertNoUnconsumedCompleteDomains.
    vi.spyOn(restorePlan, 'assertNoUnconsumedCompleteDomains').mockImplementation(() => {
      // At this point audit.db is staged in slotB/.restore_audit_staging, NOT committed to live audit.db!
      expect(readMarker(liveAuditPath)).toBe(LIVE_AUDIT_MARKER);
      throw new Error('simulated unconsumed Complete domain: future-domain');
    });

    const started = await host.invoke<{ job_id: string }>('data_governance_restore_backup', {
      backupId: manifestWithFiles.backup_id,
    });
    const job = await waitForJob(host, started.job_id, signal);

    expect(job.status).toBe('failed');
    expect(String(job.error ?? job.message ?? '')).toContain('E_RESTORE_DOMAIN_UNCONSUMED');

    // 1. Slot cutover MUST NOT be committed.
    expect(dataSpace.restoreCutoverPending()).toBeNull();
    expect(dataSpace.activeSlot()).toBe('slotA');

    // 2. Existing crypto keys MUST NOT be overwritten.
    expect(readFileSync(join(base, '.master_key'), 'utf8')).toBe(LIVE_MASTER_KEY);
    expect(readFileSync(join(base, '.secure', '.key_seed'), 'utf8')).toBe(LIVE_KEY_SEED);

    // 3. The active slot keeps its audit records and staging is cleaned up.
    expect(readMarker(liveAuditPath)).toBe(LIVE_AUDIT_MARKER);
    expect(existsSync(join(dataSpace.slotDir('slotB'), RESTORE_AUDIT_STAGING_DIR_NAME))).toBe(false);
  });

  it('atomically commits staged audit.db, crypto keys, and slot cutover when all domain validations pass', async ({ signal }) => {
    const { host, base, dataSpace, liveAuditPath } = await setupRestoreHarness();

    const manifestWithFiles = buildRestorableBackup('pr25-2-happy-commit') as BackupManifest & {
      __files: Record<string, Uint8Array>;
    };
    const files = manifestWithFiles.__files;
    delete (manifestWithFiles as Partial<typeof manifestWithFiles>).__files;
    writeBackup(hostBackupRoot(host), manifestWithFiles, files);

    const targetAuditPath = join(dataSpace.slotDir('slotB'), 'databases', 'audit.db');
    const markPending = dataSpace.markRestoreCutoverPending.bind(dataSpace);
    const cutover = vi.spyOn(dataSpace, 'markRestoreCutoverPending').mockImplementation((slot, id) => {
      expect(readMarker(targetAuditPath)).toBe(BACKUP_AUDIT_MARKER);
      markPending(slot, id);
    });
    const started = await host.invoke<{ job_id: string }>('data_governance_restore_backup', {
      backupId: manifestWithFiles.backup_id,
    });
    const job = await waitForJob(host, started.job_id, signal);

    expect(job.status, String(job.error ?? job.message ?? '')).toBe('completed');
    expect(dataSpace.restoreCutoverPending()).toMatchObject({
      target_slot: 'slotB',
      backup_id: 'pr25-2-happy-commit',
      activation_committed: false,
    });
    expect(readFileSync(join(base, '.master_key'), 'utf8')).toBe(BACKUP_MASTER_KEY);
    expect(readFileSync(join(base, '.secure', '.key_seed'), 'utf8')).toBe(BACKUP_KEY_SEED);
    expect(cutover).toHaveBeenCalledOnce();
    expect(readMarker(liveAuditPath)).toBe(LIVE_AUDIT_MARKER);
    expect(readMarker(targetAuditPath)).toBe(BACKUP_AUDIT_MARKER);
    expect(existsSync(join(base, 'databases', 'audit.db'))).toBe(false);
    expect(existsSync(join(dataSpace.slotDir('slotB'), RESTORE_AUDIT_STAGING_DIR_NAME))).toBe(false);
  });
});

import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { createCloudConfigService } from '../../../plugins/backup/src/cloud-config.ts';
import cryptoMobile from '../../crypto/mobile.ts';
import { createOpfsFiles, mobileRoots } from '../../files/opfs.ts';
import { createFakeOpfs } from '../../files/tests/__fixtures__/fake-opfs.ts';
import logMobile from '../../log/mobile.ts';
import pathsMobile from '../../paths/mobile.ts';
import secretsMobile from '../../secrets/mobile.ts';
import { createSettingsService } from '../../settings/index.ts';
import type { CoordinatedDatabaseName, SqlParam } from '../../storage/api.ts';
import { createStorageService } from '../../storage/service.ts';
import { bindArgs, planParams } from '../../storage/params.ts';
import { saveMobileAuditEntry } from '../audit.ts';
import { MobileBackupService } from '../backup.ts';
import storageMobile from '../index.ts';
import { mobileRestoreActivationPath, mobileRestoreIntentPath } from '../restore-intent.ts';
import { MobileStorageService } from '../service.ts';
import type { SqliteDatabase, SqliteModule, SqliteRuntime, SqliteStatement } from '../sqlite-wasm.ts';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));

function loadCoreMigrations(): Record<CoordinatedDatabaseName, Record<string, string>> {
  const out = { vfs: {}, chat_v2: {}, mistakes: {}, llm_usage: {} } as Record<CoordinatedDatabaseName, Record<string, string>>;
  for (const db of Object.keys(out) as CoordinatedDatabaseName[]) {
    const dir = join(REPO, 'resources/app/migrations', db);
    for (const name of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
      out[db][name] = readFileSync(join(dir, name), 'utf8');
    }
  }
  return out;
}

function createBetterSqliteRuntime(tempDir: string): SqliteRuntime & Required<Pick<SqliteRuntime, 'importDb'>> {
  const pathMap = new Map<string, string>();
  let nextPtr = 1;
  const dbMap = new Map<number, { raw: Database.Database; lastRowId: number }>();
  const stmtMap = new Map<number, { stmt: Database.Statement; rows: unknown[][] | null; rowIdx: number }>();
  const toReal = (virtualPath: string): string => {
    let real = pathMap.get(virtualPath);
    if (!real) {
      real = join(tempDir, `${pathMap.size}_${virtualPath.replace(/[^A-Za-z0-9._-]/g, '_')}`);
      pathMap.set(virtualPath, real);
    }
    return real;
  };
  const wrapDb = (raw: Database.Database, filename: string): SqliteDatabase => {
    let open = true;
    const dbPtr = nextPtr++;
    const dbState = { raw, lastRowId: 0 };
    dbMap.set(dbPtr, dbState);
    return {
      get pointer() { return open ? dbPtr : undefined; },
      filename,
      exec: (sql: string) => {
        const vacuum = /^VACUUM INTO '([^']+)'$/i.exec(sql.trim());
        if (vacuum) {
          raw.exec(`VACUUM INTO '${toReal(vacuum[1]!.replaceAll("''", "'")).replaceAll("'", "''")}'`);
          return;
        }
        raw.exec(sql);
      },
      prepare: (sql: string): SqliteStatement => {
        const stmt = raw.prepare(sql);
        const plan = planParams(sql);
        const binds: SqlParam[] = [];
        const sPtr = nextPtr++;
        const state: { stmt: Database.Statement; rows: unknown[][] | null; rowIdx: number } = { stmt, rows: null, rowIdx: -1 };
        stmtMap.set(sPtr, state);
        const colCount = () => stmt.reader ? stmt.columns().length : 0;
        return {
          pointer: sPtr,
          get columnCount() { return colCount(); },
          get parameterCount() { return plan.count; },
          bind(index: number, value) { binds[index - 1] = value as SqlParam; return this; },
          clearBindings() { binds.length = 0; return this; },
          step() {
            const args = plan.count === 0 ? [] : bindArgs(plan, binds.slice(0, plan.count));
            if (!stmt.reader) {
              const info = stmt.run(...args);
              dbState.lastRowId = Number(info.lastInsertRowid ?? 0);
              return false;
            }
            if (state.rows === null) {
              state.rows = stmt.raw(true).all(...args) as unknown[][];
              state.rowIdx = 0;
            } else {
              state.rowIdx += 1;
            }
            return state.rowIdx < state.rows.length;
          },
          reset() { state.rows = null; state.rowIdx = -1; return this; },
          finalize() { stmtMap.delete(sPtr); return 0; },
          getColumnName(i: number) { return stmt.columns()[i]!.name; },
          get(i: number) {
            const val = state.rows![state.rowIdx]![i];
            if (Buffer.isBuffer(val)) return new Uint8Array(val);
            return val;
          },
        };
      },
      close() {
        open = false;
        dbMap.delete(dbPtr);
        raw.close();
      },
      changes() { return Number(raw.prepare('SELECT changes() AS c').pluck().get() ?? 0); },
    };
  };
  const cellAt = (sPtr: number, col: number): unknown => {
    const s = stmtMap.get(sPtr);
    return s?.rows?.[s.rowIdx]?.[col];
  };
  const capi = {
    SQLITE_INTEGER: 1,
    SQLITE_FLOAT: 2,
    SQLITE_TEXT: 3,
    SQLITE_BLOB: 4,
    SQLITE_NULL: 5,
    sqlite3_libversion: () => '3.45.0',
    sqlite3_column_type: (sPtr: number, col: number) => {
      const val = cellAt(sPtr, col);
      if (val === null || val === undefined) return 5;
      if (typeof val === 'bigint') return 1;
      if (typeof val === 'number') return Number.isInteger(val) ? 1 : 2;
      if (typeof val === 'string') return 3;
      if (val instanceof Uint8Array || Buffer.isBuffer(val)) return 4;
      return 5;
    },
    sqlite3_column_int64: (sPtr: number, col: number) => {
      const val = cellAt(sPtr, col);
      return typeof val === 'bigint' ? val : BigInt(Math.trunc(Number(val ?? 0)));
    },
    sqlite3_stmt_readonly: (sPtr: number) => (stmtMap.get(sPtr)?.stmt.readonly ? 1 : 0),
    sqlite3_get_autocommit: (dPtr: number) => (dbMap.get(dPtr)?.raw.inTransaction ? 0 : 1),
    sqlite3_last_insert_rowid: (dPtr: number) => dbMap.get(dPtr)?.lastRowId ?? 0,
    sqlite3_errmsg: () => '',
    sqlite3_extended_errcode: () => 0,
    sqlite3_js_rc_str: () => 'SQLITE_OK',
  };
  return {
    sqlite3: { capi, wasm: { heap8u: () => new Uint8Array(0) } } as SqliteModule,
    open: (path: string) => wrapDb(new Database(toReal(path)), path),
    openMemory: () => wrapDb(new Database(':memory:'), ':memory:'),
    exists: (path: string) => {
      const real = pathMap.get(path);
      if (!real) return false;
      try { readFileSync(real); return true; } catch { return false; }
    },
    unlink: (path: string) => {
      const real = pathMap.get(path);
      if (real) {
        try { rmSync(real, { force: true }); } catch { /* ignore */ }
      }
    },
    exportFile: (path: string) => new Uint8Array(readFileSync(toReal(path))),
    importDb: async (path, bytes) => {
      writeFileSync(toReal(path), bytes);
      return bytes.byteLength;
    },
    migrations: loadCoreMigrations(),
  };
}

describe('mobile restore', () => {
  it.for([true, false])('checks an older VFS before activation (missing sprint_operations: %s)', async (missing, { onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), 'dstu-mobile-restore-'));
    const baseDir = '/deep-student';
    const host = await createTestHost({ app: { dataDir: baseDir } });
    const files = createOpfsFiles({ root: createFakeOpfs(), roots: mobileRoots(baseDir) });
    const runtime = createBetterSqliteRuntime(dir);
    const storage = new MobileStorageService({ runtime, baseDir });
    const vfs = Object.fromEntries(Object.entries(runtime.migrations.vfs)
      .filter(([file]) => Number(/^[UV](\d+)/.exec(file)?.[1]) <= 20261227));
    const older = { ...runtime, migrations: { ...runtime.migrations, vfs } };
    const source = new MobileStorageService({ runtime: older, baseDir: `${baseDir}/source` });
    onTestFinished(async () => {
      source.shutdown();
      storage.shutdown();
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
    });
    await host.install(cryptoMobile);
    expect((await source.migrations.runAll()).success).toBe(true);
    const original = source.database('vfs');
    original.exec(`INSERT INTO sprint_operations VALUES ('source', 'time', '{}')`);
    if (missing) original.exec('DROP TABLE sprint_operations');
    expect(original.pluck('PRAGMA quick_check')).toBe('ok');
    expect(source.migrations.currentVersion('vfs')).toBe(20261227);
    const sender = new MobileBackupService({ ctx: host.ctx, storage: source, runtime: older, files });
    const archive = await sender.exportBackup('older');

    expect((await storage.migrations.runAll()).success).toBe(true);
    storage.database('vfs').exec(`INSERT INTO sprint_operations VALUES ('recipient', 'time', '{}')`);
    const backup = new MobileBackupService({ ctx: host.ctx, storage, runtime, files });
    expect((await backup.verifyBackup('older')).base.is_valid).toBe(true);
    const stage = await backup.importArchive(archive.zipPath, 'older', undefined, true);
    expect(stage.restorable).toBe(true);
    if (missing) {
      const maintenance = vi.spyOn(storage, 'enterMaintenance');
      await expect(backup.restoreArchive(stage.backupId)).rejects.toThrow(/sprint_operations/);
      expect(maintenance).not.toHaveBeenCalled();
      expect(storage.database('vfs').pluck('SELECT operation_id FROM sprint_operations')).toBe('recipient');
      expect(await files.exists(mobileRestoreActivationPath(baseDir))).toBe(false);
    } else {
      await expect(backup.restoreArchive(stage.backupId)).resolves.toMatchObject({ preRestoreRestorable: true });
      expect(await files.exists(mobileRestoreActivationPath(baseDir))).toBe(true);
      storage.shutdown();
      const restarted = new MobileStorageService({ runtime, baseDir });
      onTestFinished(() => restarted.shutdown());
      expect(restarted.migrations.currentVersion('vfs')).toBe(20261227);
      expect((await restarted.migrations.runAll()).success).toBe(true);
      expect(restarted.database('vfs').pluck('SELECT operation_id FROM sprint_operations')).toBe('source');
    }
    expect(await files.exists(mobileRestoreIntentPath(baseDir))).toBe(false);
  });
});

describe('storage-mobile commands', () => {
  it('registers all declared commands and implements audit query/cleanup, unified export, and OPFS file ops', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dstu-storage-mobile-cmd-'));
    const host = await createTestHost({
      app: { dataDir: '/deep-student', platform: 'linux', version: '0.20.1' },
      shell: async (op) => {
        if (op === 'mobile:legacy-databases') return null;
        if (op === 'mobile:save-backup') return { method: 'download' };
        throw new Error(`unexpected shell op ${op}`);
      },
    });
    try {
      const files = createOpfsFiles({ root: createFakeOpfs(), roots: mobileRoots('/deep-student') });
      host.ctx.reflect.provide('files', files);
      host.ctx.reflect.provide('sqliteRuntime', createBetterSqliteRuntime(tmpDir));
      await host.install(cryptoMobile);
      await host.install(pathsMobile);
      await host.install(logMobile);
      await host.install(secretsMobile);
      await host.install(storageMobile);

      const coverage = host.coverage();
      expect(coverage.declaredNotRegistered).toEqual([]);
      expect(coverage.registeredNotDeclared).toEqual([]);
      const maint = await host.invoke<{ is_in_maintenance_mode: boolean }>('data_governance_get_maintenance_status');
      expect(maint.is_in_maintenance_mode, JSON.stringify(maint)).toBe(false);

      // 1. App info & OPFS file ops
      expect(await host.invoke('get_app_data_dir')).toBe('/deep-student');
      expect(await host.invoke('get_app_version')).toBe('0.20.1');

      const txtPath = '/deep-student/local/hello.txt';
      const copyPath = '/deep-student/local/hello-copy.txt';
      expect(await host.invoke('save_text_to_file', { path: txtPath, content: '你好 mobile' })).toBeNull();
      expect(await host.invoke('read_file_text', { path: txtPath })).toBe('你好 mobile');
      const expectedBytes = new TextEncoder().encode('你好 mobile');
      expect(await host.invoke('get_file_size', { path: txtPath })).toBe(expectedBytes.byteLength);
      const readRaw = await host.invoke<Uint8Array>('read_file_bytes', { path: txtPath });
      expect(readRaw).toEqual(expectedBytes);
      const growingPath = '/deep-student/local/growing.mp4';
      const limit = 8;
      await files.writeBytes(growingPath, new Uint8Array(limit));
      const read = { path: growingPath, maxBytes: limit };
      expect(await host.invoke('read_file_bytes', read)).toEqual(new Uint8Array(limit));
      const stat = files.stat.bind(files);
      vi.spyOn(files, 'stat').mockImplementationOnce(async path => {
        const before = await stat(path);
        await files.writeBytes(path, new Uint8Array(limit + 1));
        return before;
      });
      await expect(host.invoke('read_file_bytes', read)).rejects.toMatchObject({ error_type: 'FileSystem' });

      const hash = await host.invoke<string>('hash_file', { path: txtPath });
      expect(hash).toMatch(/^[0-9a-f]{64}$/);

      expect(await host.invoke('copy_file', { sourcePath: txtPath, destPath: copyPath })).toBeNull();
      expect(await host.invoke('hash_file', { path: copyPath })).toBe(hash);
      await expect(host.invoke('copy_file', { sourcePath: txtPath, destPath: txtPath })).rejects.toMatchObject({ error_type: 'Validation' });
      await expect(host.invoke('read_file_text', { path: '/etc/passwd' })).rejects.toMatchObject({ error_type: 'Validation' });

      // Invalid UTF-8 rejected in read_file_text
      await files.writeBytes('/deep-student/local/bad-utf8.bin', new Uint8Array([0xff, 0xfe]), { createParents: true });
      await expect(host.invoke('read_file_text', { path: '/deep-student/local/bad-utf8.bin' })).rejects.toMatchObject({ error_type: 'FileSystem' });

      // 2. Audit log query + cleanup (backup/verify/cancel/delete coverage lives in upstream's backup tests)
      saveMobileAuditEntry(host.ctx.storage.database('audit'), {
        id: 'audit-1',
        operationType: 'Backup',
        operationData: { type: 'Backup', backup_type: 'Auto', file_count: 1, total_size: 0 },
        target: 'auto_verify/backup-x',
        status: 'Completed',
        durationMs: 1,
        details: null,
        errorMessage: null,
      });
      const auditPage = await host.invoke<{ logs: Array<{ operation_type: string }>; total: number }>('data_governance_get_audit_logs', {});
      expect(auditPage.total).toBeGreaterThanOrEqual(1);
      const token = `AUDIT_CLEANUP_${Math.floor(Date.now() / 1000)}`;
      const cleanedCount = await host.invoke<number>('data_governance_cleanup_audit_logs', {
        keepRecent: 100,
        confirmationToken: token,
      });
      expect(cleanedCount).toBe(0);
      await expect(host.invoke('data_governance_cleanup_audit_logs', {
        keepRecent: 10,
        confirmationToken: token,
      })).rejects.toContain('keep_recent');

      // 3. Unified backup export
      host.ctx.storage.database('mistakes').run(
        'INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)',
        ['ui.lang', '"zh"', '2026-01-01T00:00:00Z'],
      );
      const privateValue = 'mobile-device-private';
      for (const key of ['internal.sync.last_instance', 'cloud_storage.config.safe_v1', 'desktop.lastExportDir']) {
        host.ctx.storage.database('mistakes').run(
          'INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)',
          [key, privateValue, '2026-01-01T00:00:00Z'],
        );
      }
      host.ctx.reflect.provide('llm', {
        getApiConfigs: async () => [{ id: 'cfg-1', provider: 'deepseek', apiKey: privateValue, headers: { token: privateValue } }],
        getModelAssignments: async () => ({ chat: 'cfg-1' }),
      } as never);
      const unified = await host.invoke<{ version: string; traditional_data: { settings: { system_settings: Record<string, string>; api_configurations: unknown[] } } }>(
        'export_unified_backup_data',
        { options: { include_settings: true } },
      );
      expect(unified.version).toBe('3.0');
      expect(unified.traditional_data.settings.system_settings['ui.lang']).toBe('"zh"');
      expect(unified.traditional_data.settings.api_configurations).toEqual([{ id: 'cfg-1', provider: 'deepseek' }]);
      expect(JSON.stringify(unified)).not.toContain(privateValue);
      expect(unified.traditional_data.settings).toMatchObject({ model_assignments: { chat: 'cfg-1' } });

      // 4. Async export/import ZIP commands wrap rejections cleanly via guardAsync
      await expect(host.invoke('data_governance_export_zip', {
        backupId: 'missing-backup',
        useStoredCloudEncryptionPassword: true,
      })).rejects.toContain('未找到已保存的云端加密密码');
      await expect(host.invoke('data_governance_import_zip', {
        zipPath: '/deep-student/missing.zip',
        useStoredCloudEncryptionPassword: true,
      })).rejects.toContain('未找到已保存的云端加密密码');

      // The mobile cloud service loads after storage. An unresolved pre-upgrade
      // stage must block stored keys without breaking the ZIP string error ABI.
      const secrets = host.ctx.secrets;
      const store = secrets.openFallbackStore();
      const settings = createSettingsService({
        db: () => host.ctx.storage.database('mistakes'), secrets, secureStore: () => store,
      });
      host.ctx.reflect.provide('cloudConfig', createCloudConfigService({
        secrets, settings, dataDir: host.app.dataDir, warn: () => undefined,
      }));
      await store.saveCloudCredentials({ encryptionPassword: 'old-mobile-password' });
      const generation = await store.writeStagedCloudCredentials({ encryptionPassword: 'next-mobile-password' }, false);
      const args = { backupId: 'pending-publication', useStoredCloudEncryptionPassword: true };
      await expect(host.invoke('data_governance_export_zip', args))
        .rejects.toContain('E_CLOUD_CONFIG_PUBLICATION_INCOMPLETE');
      await expect(host.invoke('data_governance_export_zip', { ...args, encryptionPassword: 'short' }))
        .rejects.toContain('备份密码至少需要 8 个字符');
      expect((await store.getStagedCloudCredentialsRecord())?.generation).toBe(generation);
    } finally {
      await host.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rehearseRestoreMigration and migrations.runAll succeed on Desktop-migrated databases with __governance_schema_fingerprints and reject drifted schemas', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dstu-mobile-desktop-fp-'));
    const desktopDir = join(tmpDir, 'desktop');
    const mobileDir = join(tmpDir, 'mobile');
    mkdirSync(mobileDir, { recursive: true });
    const desktop = createStorageService({ baseDir: desktopDir, dataLocalDir: desktopDir });
    const runtime = createBetterSqliteRuntime(mobileDir);
    const mobile = new MobileStorageService({ runtime, baseDir: '/deep-student' });
    try {
      const desktopReport = await desktop.migrations.runAll();
      expect(desktopReport.success).toBe(true);
      const coreIds: CoordinatedDatabaseName[] = ['vfs', 'llm_usage', 'chat_v2', 'mistakes'];
      const desktopPaths = Object.fromEntries(
        coreIds.map(id => [id, desktop.database(id).path]),
      ) as Record<CoordinatedDatabaseName, string>;
      // Verify Desktop populated __governance_schema_fingerprints on all 4 core databases.
      for (const id of coreIds) {
        const count = desktop.database(id).pluck<number>(
          'SELECT COUNT(*) FROM __governance_schema_fingerprints WHERE canonical_schema IS NOT NULL',
        );
        expect(Number(count ?? 0)).toBeGreaterThan(0);
      }
      desktop.dispose();

      // 1. MobileStorageService.rehearseRestoreMigration passes on all 4 valid Desktop-originated DBs
      //    and rejects a drifted schema with a clear schema mismatch error.
      const openMemorySpy = vi.spyOn(runtime, 'openMemory');
      for (const id of coreIds) {
        const scratchPath = `/deep-student/backup-validation-${id === 'vfs' ? '1111' : id === 'llm_usage' ? '2222' : id === 'chat_v2' ? '3333' : '4444'}.db`;
        await runtime.importDb(scratchPath, new Uint8Array(readFileSync(desktopPaths[id])));
        expect(() => mobile.rehearseRestoreMigration(id, scratchPath)).not.toThrow();
        runtime.unlink(scratchPath);
      }

      // Drifted Desktop DB: drop an expected table while leaving __governance_schema_fingerprints intact
      const driftedVfsBytes = (() => {
        const driftedFile = join(tmpDir, 'vfs-drifted.db');
        writeFileSync(driftedFile, readFileSync(desktopPaths.vfs));
        const driftedConn = new Database(driftedFile);
        try {
          driftedConn.exec('DROP TABLE sprint_operations');
        } finally {
          driftedConn.close();
        }
        return new Uint8Array(readFileSync(driftedFile));
      })();
      const driftedScratch = '/deep-student/backup-validation-deadbeef.db';
      await runtime.importDb(driftedScratch, driftedVfsBytes);
      expect(() => mobile.rehearseRestoreMigration('vfs', driftedScratch)).toThrow(/Schema fingerprint drift/);
      runtime.unlink(driftedScratch);

      // 2. MobileStorageService.migrations.runAll passes on all 4 Desktop-originated DBs at mobile.pathOf(id)
      //    (validating recorded Desktop fingerprints without recreating fresh empty DBs).
      for (const id of coreIds) {
        await runtime.importDb(mobile.pathOf(id), new Uint8Array(readFileSync(desktopPaths[id])));
      }
      const mobileReport = await mobile.migrations.runAll();
      expect(mobileReport.success).toBe(true);
      expect(mobileReport.databases).toHaveLength(coreIds.length);
      for (const dbReport of mobileReport.databases) {
        expect(dbReport.success).toBe(true);
        expect(dbReport.fromVersion).toBeGreaterThan(0);
        expect(dbReport.fromVersion).toBe(dbReport.toVersion);
        expect(dbReport.appliedCount).toBe(0);
      }
      expect(openMemorySpy.mock.calls.length).toBeGreaterThanOrEqual(coreIds.length);

      // 3. A drifted Desktop-originated DB installed at mobile.pathOf('vfs') is rejected by migrations.runAll().
      mobile.shutdown();
      await runtime.importDb(mobile.pathOf('vfs'), driftedVfsBytes);
      const mobileDrifted = new MobileStorageService({ runtime, baseDir: '/deep-student' });
      try {
        const driftedReport = await mobileDrifted.migrations.runAll();
        expect(driftedReport.success).toBe(false);
        const vfsReport = driftedReport.databases.find(d => d.id === 'vfs');
        expect(vfsReport?.success).toBe(false);
        expect(vfsReport?.error).toMatch(/Schema fingerprint drift/);
      } finally {
        mobileDrifted.shutdown();
      }
    } finally {
      mobile.shutdown();
      try { desktop.dispose(); } catch { /* already disposed */ }
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

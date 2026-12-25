import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { Connection } from '../../storage/connection.ts';
import { DEFAULT_MIGRATIONS_DIR } from '../../storage/migration/definitions/index.ts';
import { computeSchemaFingerprint, ensureSchemaFingerprintTable } from '../../storage/migration/fingerprint.ts';
import { CHAT_V2_MIGRATIONS } from '../../storage/migration/definitions/chat_v2.ts';
import { Runner } from '../../storage/migration/refinery-core.ts';
import { PROFILES } from '../../storage/profiles.ts';
import type { MobileConnection } from '../connection.ts';
import { migrateMobileDatabase, migrationsFromSources } from '../migrations.ts';

type DbId = 'vfs' | 'llm_usage' | 'chat_v2' | 'mistakes';

function loadFiles(id: DbId): Record<string, string> {
  const dir = join(DEFAULT_MIGRATIONS_DIR, id);
  return Object.fromEntries(
    readdirSync(dir)
      .filter(name => name.endsWith('.sql'))
      .map(name => [name, readFileSync(join(dir, name), 'utf8')]),
  );
}

function openTempDb(label: string) {
  const dir = mkdtempSync(join(tmpdir(), `dstu-mobile-mig-${label}-`));
  const dbPath = join(dir, `${label}.db`);
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    open: () => new Connection(dbPath, { label, profile: PROFILES.plain }),
  };
}

function fixture(id: DbId, version?: number) {
  const files = loadFiles(id);
  const migrations = migrationsFromSources(files);
  const conn = new Connection(':memory:', { label: id, profile: PROFILES.plain });
  onTestFinished(() => {
    if (conn.open) conn.close();
  });
  new Runner(migrations, version === undefined ? undefined : { target: { kind: 'Version', version } }).run(conn);
  const migrate = (bundle: Readonly<Record<string, string>> = files, openScratch?: () => Connection) =>
    migrateMobileDatabase(id, conn as unknown as MobileConnection, bundle, undefined, openScratch);
  const history = () => conn.all('SELECT version, name, applied_on, checksum FROM refinery_schema_history ORDER BY version');
  return { conn, files, migrations, migrate, history };
}

describe('mobile migration atomic rollback and history integrity', () => {
  it('rolls back VFS migration atomically when BEFORE INSERT RAISE(IGNORE) suppresses history write, then upgrades cleanly on retry', () => {
    const files = loadFiles('vfs');
    const migrations = migrationsFromSources(files);
    const latest = migrations.at(-1)!.version;
    const temp = openTempDb('vfs');
    let conn = temp.open();
    try {
      new Runner(migrations, { target: { kind: 'Version', version: 20261227 } }).run(conn);
      conn.exec(`CREATE TRIGGER fault BEFORE INSERT ON refinery_schema_history
        WHEN NEW.version = 20261228 BEGIN SELECT RAISE(IGNORE); END;`);
      const original = conn.all('SELECT version, name, applied_on, checksum FROM refinery_schema_history ORDER BY version');
      const failed = migrateMobileDatabase('vfs', conn as unknown as MobileConnection, files);
      conn.close();
      conn = temp.open();
      expect(failed).toMatchObject({ success: false, fromVersion: 20261227, toVersion: 20261227, appliedCount: 0 });
      expect(failed.error).toContain('未写入迁移历史');
      expect(conn.all('SELECT version, name, applied_on, checksum FROM refinery_schema_history ORDER BY version')).toEqual(original);
      expect(conn.pluck("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='qbank_answer_receipts'")).toBe(0);

      conn.exec('DROP TRIGGER fault');
      const retried = migrateMobileDatabase('vfs', conn as unknown as MobileConnection, files);
      expect(retried).toMatchObject({
        success: true,
        fromVersion: 20261227,
        toVersion: latest,
        appliedCount: migrations.filter(m => m.version > 20261227).length,
      });
      conn.close();
      conn = temp.open();
      expect(conn.pluck("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='qbank_answer_receipts'")).toBe(1);
      const after = conn.all('SELECT version, name, applied_on, checksum FROM refinery_schema_history ORDER BY version');
      expect(after.slice(0, original.length)).toEqual(original);
      const repeat = migrateMobileDatabase('vfs', conn as unknown as MobileConnection, files);
      expect(repeat).toMatchObject({ success: true, fromVersion: latest, toVersion: latest, appliedCount: 0 });
      expect(conn.all('SELECT version, name, applied_on, checksum FROM refinery_schema_history ORDER BY version')).toEqual(after);
    } finally {
      if (conn.open) conn.close();
    }
  });

  it('rolls back the VFS migration when an AFTER INSERT trigger hides a missing table by truncating history, then upgrades cleanly on retry', () => {
    const files = loadFiles('vfs');
    const migrations = migrationsFromSources(files);
    const latest = migrations.at(-1)!.version;
    const temp = openTempDb('vfs');
    let conn = temp.open();
    try {
      new Runner(migrations, { target: { kind: 'Version', version: 20261227 } }).run(conn);
      conn.exec(`DROP TABLE sprint_operations;
        CREATE TRIGGER trim_history AFTER INSERT ON refinery_schema_history
        WHEN NEW.version = 20261228 BEGIN
          DELETE FROM refinery_schema_history WHERE version >= 20261226;
        END;`);
      const original = conn.all('SELECT version, name, applied_on, checksum FROM refinery_schema_history ORDER BY version');
      const failed = migrateMobileDatabase('vfs', conn as unknown as MobileConnection, files);
      conn.close();
      conn = temp.open();
      expect(failed).toMatchObject({ success: false, fromVersion: 20261227, toVersion: 20261227, appliedCount: 0 });
      expect(failed.error).toContain('20261228');
      expect(conn.all('SELECT version, name, applied_on, checksum FROM refinery_schema_history ORDER BY version')).toEqual(original);
      expect(conn.pluck("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='qbank_answer_receipts'")).toBe(0);

      conn.exec('DROP TRIGGER trim_history');
      conn.exec(files['V20261226__sprint_operations.sql']!);
      const retried = migrateMobileDatabase('vfs', conn as unknown as MobileConnection, files);
      expect(retried).toMatchObject({
        success: true,
        fromVersion: 20261227,
        toVersion: latest,
        appliedCount: migrations.filter(m => m.version > 20261227).length,
      });
      conn.close();
      conn = temp.open();
      expect(conn.pluck("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='qbank_answer_receipts'")).toBe(1);
      const repeat = migrateMobileDatabase('vfs', conn as unknown as MobileConnection, files);
      expect(repeat).toMatchObject({ success: true, fromVersion: latest, toVersion: latest, appliedCount: 0 });
    } finally {
      if (conn.open) conn.close();
    }
  });

  it('rejects a future schema history version without mutating history', () => {
    const { conn, migrations, migrate, history } = fixture('vfs');
    const latest = migrations.at(-1)!.version;
    const future = latest + 10000;
    conn.run("INSERT INTO refinery_schema_history VALUES (?, 'future', '2027-01-01T01:00:00Z', '123')", [future]);
    const before = history();
    const result = migrate();
    expect(result).toMatchObject({ success: false, fromVersion: future, toVersion: future, appliedCount: 0 });
    expect(result.error).toContain(`V${future}`);
    expect(history()).toEqual(before);
  });

  it('recognizes uppercase REFINERY_SCHEMA_HISTORY case-insensitively and rejects future versions instead of misreading as V0', () => {
    const { conn, migrations, migrate, history } = fixture('vfs');
    const latest = migrations.at(-1)!.version;
    const future = latest + 10000;
    conn.exec('ALTER TABLE refinery_schema_history RENAME TO tmp; ALTER TABLE tmp RENAME TO REFINERY_SCHEMA_HISTORY;');
    conn.run("INSERT INTO refinery_schema_history VALUES (?, 'future', '2027-01-01T01:00:00Z', '123')", [future]);
    const before = history();
    const result = migrate();
    expect(result).toMatchObject({ success: false, fromVersion: future, toVersion: future, appliedCount: 0 });
    expect(result.error).toContain(`V${future}`);
    expect(history()).toEqual(before);
  });

  it('upgrades a valid database whose history table uses uppercase REFINERY_SCHEMA_HISTORY', () => {
    const { conn, migrations, migrate } = fixture('vfs', 20261227);
    const latest = migrations.at(-1)!.version;
    conn.exec('ALTER TABLE refinery_schema_history RENAME TO tmp; ALTER TABLE tmp RENAME TO REFINERY_SCHEMA_HISTORY;');
    const result = migrate();
    expect(result).toMatchObject({
      success: true,
      fromVersion: 20261227,
      toVersion: latest,
      appliedCount: migrations.filter(m => m.version > 20261227).length,
    });
    expect(migrate()).toMatchObject({ success: true, fromVersion: latest, toVersion: latest, appliedCount: 0 });
  });

  it('rejects history rows with mismatched migration names or unverified checksum divergence', () => {
    const { conn, migrations, migrate, history } = fixture('vfs');
    const latest = migrations.at(-1)!.version;
    conn.run("UPDATE refinery_schema_history SET name='unrelated', checksum='456' WHERE version=?", [latest]);
    const before = history();
    const result = migrate();
    expect(result).toMatchObject({ success: false, fromVersion: latest, toVersion: latest, appliedCount: 0 });
    expect(result.error).toContain('名称不匹配');
    expect(history()).toEqual(before);
  });

  it('rejects same-name checksum mismatch when the corresponding contract verification fails', () => {
    const { conn, migrate, history } = fixture('llm_usage');
    conn.exec("UPDATE refinery_schema_history SET checksum = '999' WHERE version = 20260826; DROP INDEX idx_llm_usage_logs_run_id;");
    const before = history();
    const result = migrate();
    expect(result).toMatchObject({ success: false, fromVersion: 20260826, toVersion: 20260826, appliedCount: 0 });
    expect(result.error).toContain('idx_llm_usage_logs_run_id');
    expect(history()).toEqual(before);
  });

  it('fails fast before running any pending migration when an intermediate bundled SQL file is missing', () => {
    const { conn, files, migrations, migrate, history } = fixture('llm_usage', 20260525);
    const before = history();
    const broken = { ...files };
    delete broken['V20260824__add_cache_write_tokens.sql'];
    const failed = migrate(broken);
    expect(failed).toMatchObject({ success: false, fromVersion: 20260525, toVersion: 20260525, appliedCount: 0 });
    expect(failed.error).toContain('V20260824__add_cache_write_tokens.sql');
    expect(conn.all("SELECT name FROM pragma_table_info('llm_usage_logs') WHERE name IN ('cache_write_tokens', 'variant_id')")).toEqual([]);
    expect(history()).toEqual(before);

    const retry = migrate(files);
    expect(retry).toMatchObject({ success: true, fromVersion: 20260525, toVersion: migrations.at(-1)!.version, appliedCount: 2 });
    expect(conn.pluck("SELECT COUNT(*) FROM pragma_table_info('llm_usage_logs') WHERE name IN ('cache_write_tokens', 'variant_id')")).toBe(2);
    expect(migrate(files)).toMatchObject({ success: true, toVersion: migrations.at(-1)!.version, appliedCount: 0 });
  });

  it.each([
    ['renaming the new row', "UPDATE refinery_schema_history SET name = 'other' WHERE version = NEW.version"],
    ['forging a baseline', "UPDATE refinery_schema_history SET name = 'baseline', checksum = '0' WHERE version = NEW.version"],
    ['changing only the checksum', "UPDATE refinery_schema_history SET checksum = '1' WHERE version = NEW.version"],
    ['invalidating the timestamp', "UPDATE refinery_schema_history SET applied_on = 'invalid' WHERE version = NEW.version"],
    ['deleting the preceding step', 'DELETE FROM refinery_schema_history WHERE version = 20260824'],
    ['inserting another version', "INSERT INTO refinery_schema_history VALUES (20260825, 'extra', NEW.applied_on, '0')"],
  ])('rejects %s while keeping only the committed prefix', (_, rewrite) => {
    const { conn, migrate } = fixture('llm_usage', 20260525);
    conn.exec(`CREATE TRIGGER rewrite_history AFTER INSERT ON refinery_schema_history
      WHEN NEW.version = 20260826 BEGIN ${rewrite}; END;`);
    expect(migrate()).toMatchObject({ success: false, toVersion: 20260824, appliedCount: 1, error: expect.stringContaining('20260826') });
    expect(conn.all('SELECT version FROM refinery_schema_history WHERE version > 20260525')).toEqual([{ version: 20260824 }]);
    expect(conn.pluck("SELECT COUNT(*) FROM pragma_table_info('llm_usage_logs') WHERE name = 'variant_id'")).toBe(0);
  });

  it('rolls back business DML that rewrites history and accepts unchanged legacy rows and gaps on retry', () => {
    const { conn, migrate, history } = fixture('llm_usage', 20260524);
    conn.exec(`DELETE FROM refinery_schema_history WHERE version = 20260131;
      UPDATE refinery_schema_history SET name = 'baseline', checksum = '0' WHERE version = 20260130;
      UPDATE refinery_schema_history SET checksum = '123' WHERE version = 20260201;
      INSERT INTO __change_log (table_name, record_id, operation) VALUES ('llm_usage_daily', 'daily', 'INSERT');
      CREATE TABLE audit(record_id TEXT);
      CREATE TRIGGER audit_cleanup AFTER DELETE ON __change_log BEGIN INSERT INTO audit VALUES (OLD.record_id); END;
      CREATE TRIGGER change_history AFTER DELETE ON __change_log BEGIN
        UPDATE refinery_schema_history SET checksum = '0' WHERE version = 20260201;
      END;`);
    const before = history();
    expect(migrate()).toMatchObject({ success: false, toVersion: 20260524, appliedCount: 0, error: expect.stringContaining('20260525') });
    expect(history()).toEqual(before);
    expect(conn.pluck('SELECT record_id FROM __change_log')).toBe('daily');
    expect(conn.pluck('SELECT COUNT(*) FROM audit')).toBe(0);
    conn.exec('DROP TRIGGER change_history');
    expect(migrate().success).toBe(true);
    expect(history().slice(0, before.length)).toEqual(before);
    expect(conn.all('SELECT record_id FROM audit')).toEqual([{ record_id: 'daily' }]);
  });

  it('checks the initial adoption of an existing schema before committing the baseline', () => {
    const { conn, migrate, history } = fixture('llm_usage', 20260130);
    conn.exec(`DELETE FROM refinery_schema_history;
      CREATE TRIGGER rewrite_baseline AFTER INSERT ON refinery_schema_history
      WHEN NEW.version = 20260130 BEGIN
        UPDATE refinery_schema_history SET checksum = '0' WHERE version = NEW.version;
      END;`);
    expect(migrate()).toMatchObject({ success: false, toVersion: 0, appliedCount: 0, error: expect.stringContaining('20260130') });
    expect(history()).toEqual([]);
    conn.exec('DROP TRIGGER rewrite_baseline');
    expect(migrate().success).toBe(true);
  });

  it('rejects a runner that returns normally without reaching the bundled version', () => {
    const { migrate } = fixture('llm_usage', 20260824);
    const run = vi.spyOn(Runner.prototype, 'run').mockReturnValueOnce([]);
    onTestFinished(() => {
      run.mockRestore();
    });
    expect(migrate()).toMatchObject({ success: false, toVersion: 20260824, appliedCount: 0, error: expect.stringContaining('20260826') });
  });

  it('verifies recorded schema fingerprints read-only before upgrading when openScratch is supplied', () => {
    const version = 20260711;
    const { conn, files, migrate } = fixture('chat_v2', version);
    const openScratch = () => new Connection(':memory:', { label: 'migration-scratch', profile: PROFILES.plain });
    const defs = CHAT_V2_MIGRATIONS.map(spec => ({
      refineryVersion: spec.refineryVersion,
      name: spec.name,
      sql: files[spec.file.slice(spec.file.lastIndexOf('/') + 1)]!,
      expectedTables: spec.expectedTables ?? [],
      expectedColumns: spec.expectedColumns ?? [],
      expectedIndexes: spec.expectedIndexes ?? [],
      expectedQueries: spec.expectedQueries ?? [],
      idempotent: spec.idempotent ?? false,
    }));
    const set = { databaseName: 'chat_v2' as const, migrations: defs, get: () => undefined, pending: () => [], latestVersion: () => version, count: () => defs.length };
    const fp = computeSchemaFingerprint(conn, set, version);
    ensureSchemaFingerprintTable(conn, () => undefined);
    conn.run(
      `INSERT INTO __governance_schema_fingerprints (database_id, schema_version, fingerprint, verified_at, canonical_schema) VALUES (?, ?, ?, '2026-07-11T00:00:00Z', ?)`,
      ['chat_v2', version, fp.hash, fp.canonicalSchema],
    );
    const triggerSql = conn.pluck<string>("SELECT sql FROM sqlite_master WHERE name = 'trg__change_log_session_tags_insert'")!;
    conn.exec('DROP TRIGGER trg__change_log_session_tags_insert;');
    expect(migrate(files, openScratch)).toMatchObject({
      success: false,
      fromVersion: version,
      toVersion: version,
      appliedCount: 0,
      error: expect.stringContaining('Schema fingerprint drift'),
    });
    conn.exec(triggerSql);
    const ok = migrate(files, openScratch);
    expect(ok.success, ok.error ?? '').toBe(true);
    expect(conn.pluck<string>('SELECT verified_at FROM __governance_schema_fingerprints WHERE schema_version = ?', [version])).toBe('2026-07-11T00:00:00Z');
  });
});

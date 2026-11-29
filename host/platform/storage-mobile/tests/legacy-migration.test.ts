import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Connection } from '../../storage/connection.ts';
import { PROFILES } from '../../storage/profiles.ts';
import { Runner } from '../../storage/migration/refinery-core.ts';
import type { MobileConnection } from '../connection.ts';
import { migrateMobileDatabase, migrationsFromSources } from '../migrations.ts';

it('upgrades a legacy VFS schema with existing sync columns and no refinery history', () => {
  const dir = join(import.meta.dirname, '../../../../resources/app/migrations/vfs');
  const sources = Object.fromEntries(readdirSync(dir).filter(name => name.endsWith('.sql')).map(name => [name, readFileSync(join(dir, name), 'utf8')]));
  const conn = new Connection(':memory:', { label: 'legacy-vfs', profile: PROFILES.plain });
  try {
    const migrations = migrationsFromSources(sources);
    new Runner(migrations, { target: { kind: 'Version', version: 20260201 } }).run(conn);
    conn.exec(`DROP TABLE refinery_schema_history; CREATE TABLE vfs_schema_history(version INTEGER);
      CREATE TABLE notes_schema_history(version INTEGER);`);
    // A partially applied later ALTER must skip the existing column but still
    // create its other columns/indexes and run its data migration.
    conn.exec(`ALTER TABLE files ADD COLUMN processing_status TEXT DEFAULT 'pending';`);
    const result = migrateMobileDatabase('vfs', conn as unknown as MobileConnection, sources);
    expect(result.success, result.error ?? '').toBe(true);
    expect(conn.pluck("SELECT COUNT(*) FROM pragma_table_info('resources') WHERE name='device_id'")).toBe(1);
    expect(conn.pluck('SELECT checksum FROM refinery_schema_history WHERE version=20260201')).toBe(migrations.find(m => m.version === 20260201)!.checksum.toString());
    expect(migrateMobileDatabase('vfs', conn as unknown as MobileConnection, sources).success).toBe(true);
  } finally { conn.close(); }
});

it('upgrades a legacy __sync_conflicts table missing data_hash and containing duplicate unresolved rows', () => {
  const dir = join(import.meta.dirname, '../../../../resources/app/migrations/vfs');
  const sources = Object.fromEntries(readdirSync(dir).filter(name => name.endsWith('.sql')).map(name => [name, readFileSync(join(dir, name), 'utf8')]));
  const conn = new Connection(':memory:', { label: 'legacy-conflicts-mobile', profile: PROFILES.plain });
  try {
    const migrations = migrationsFromSources(sources);
    new Runner(migrations, { target: { kind: 'Version', version: 20261125 } }).run(conn);
    conn.exec(`
      CREATE TABLE __sync_conflicts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        table_name TEXT NOT NULL,
        record_id TEXT NOT NULL,
        side TEXT NOT NULL,
        data_json TEXT NOT NULL,
        winning_device_id TEXT,
        losing_device_id TEXT,
        detected_at TEXT NOT NULL DEFAULT (datetime('now')),
        resolved_at TEXT,
        resolution TEXT
      );
      INSERT INTO __sync_conflicts (table_name, record_id, side, data_json, resolved_at, resolution) VALUES
        ('notes', 'n1', 'local', '{"v":1}', NULL, NULL),
        ('notes', 'n1', 'local', '{"v":2}', NULL, NULL),
        ('notes', 'n1', 'local', '{"v":0}', '2026-01-01T00:00:00Z', 'keep_local'),
        ('notes', 'n1', 'cloud', '{"v":3}', NULL, NULL);
    `);
    const result = migrateMobileDatabase('vfs', conn as unknown as MobileConnection, sources);
    expect(result.success, result.error ?? '').toBe(true);
    expect(conn.pluck("SELECT COUNT(*) FROM pragma_table_info('__sync_conflicts') WHERE name='data_hash'")).toBe(1);
    expect(
      conn.all<{ id: number; side: string; data_json: string }>(
        'SELECT id, side, data_json FROM __sync_conflicts WHERE resolved_at IS NULL ORDER BY id ASC',
      ),
    ).toEqual([
      { id: 2, side: 'local', data_json: '{"v":2}' },
      { id: 4, side: 'cloud', data_json: '{"v":3}' },
    ]);
    expect(conn.pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NOT NULL')).toBe(1);
  } finally { conn.close(); }
});

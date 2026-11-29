/**
 * 迁移协调器在 pre-repair / 兼容修复中共用的小工具，逐个对应 coordinator.rs 中的同名方法：
 * `column_exists`、`table_exists`、`index_exists`、`trigger_exists`、`add_column_if_missing`、
 * `ensure_refinery_history_table`、`is_migration_recorded`、`mark_migration_complete`、
 * `replay_migration_without_alter_add_columns`、`ensure_change_log_table`。
 */
import type { RunResult, SqlParams, SqlValue } from '../api.ts';
import type { Connection } from '../connection.ts';
import { sha256HexSync } from '../../crypto/sync.ts';
import { MigrationError, errorText } from './errors.ts';
import { chronoRfc3339Now, type Runner } from './refinery-core.ts';
import { sqlWithoutAlterAddColumns, rustTrim } from './sql-text.ts';
import type { VerifierConnection } from './verifier.ts';

const SYNC_CONFLICTS_CORE_COLUMNS = ['id', 'table_name', 'record_id', 'side', 'data_json', 'resolved_at'] as const;
const SYNC_CONFLICTS_OPTIONAL_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['data_hash', "TEXT NOT NULL DEFAULT ''"],
  ['winning_device_id', 'TEXT'],
  ['losing_device_id', 'TEXT'],
  ['detected_at', "TEXT NOT NULL DEFAULT ''"],
  ['resolution', 'TEXT'],
];

const SYNC_CONFLICTS_UPGRADE_TMP_TABLE = '__sync_conflicts__upgrade_tmp';
const CREATE_SYNC_CONFLICTS_TEMP_SQL = `
  CREATE TABLE ${SYNC_CONFLICTS_UPGRADE_TMP_TABLE} (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    table_name TEXT NOT NULL,
    record_id TEXT NOT NULL,
    side TEXT NOT NULL CHECK(side IN ('local','cloud')),
    data_json TEXT NOT NULL,
    data_hash TEXT NOT NULL DEFAULT '',
    winning_device_id TEXT,
    losing_device_id TEXT,
    detected_at TEXT NOT NULL DEFAULT (datetime('now')),
    resolved_at TEXT,
    resolution TEXT
  )
`;

function pickNonEmptyString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value;
  }
  return null;
}

function isResolvedLegacyConflictRow(row: Record<string, SqlValue>, columns: ReadonlySet<string>): boolean {
  if (columns.has('resolved_at')) {
    const val = row.resolved_at;
    return val !== null && val !== undefined && String(val).trim() !== '';
  }
  if (columns.has('resolved')) {
    const val = row.resolved;
    if (val === null || val === undefined) return false;
    if (typeof val === 'number' || typeof val === 'bigint') return Number(val) !== 0;
    const text = String(val).trim().toLowerCase();
    return text !== '' && text !== '0' && text !== 'false';
  }
  if (columns.has('status')) {
    const val = row.status;
    if (val === null || val === undefined) return false;
    const text = String(val).trim().toLowerCase();
    return text !== '' && text !== 'unresolved' && text !== 'pending' && text !== 'open';
  }
  return false;
}

/** 修复工具与修复步骤实际用到的连接能力；桌面 `Connection` 与移动端 `MobileConnection` 都满足。 */
export interface RepairConnection extends VerifierConnection {
  run(sql: string, params?: SqlParams): RunResult;
  exec(sql: string): void;
  pragmaValue(pragma: string): SqlValue;
}

export type MigrationLog = (level: 'debug' | 'info' | 'warn' | 'error', message: string, fields?: Record<string, unknown>) => void;

function db<T>(fn: () => T, wrap?: (msg: string) => string): T {
  try {
    return fn();
  } catch (error) {
    throw MigrationError.database(wrap === undefined ? errorText(error) : wrap(errorText(error)), error);
  }
}

export class RepairHelpers<C extends RepairConnection = Connection> {
  readonly conn: C;
  readonly log: MigrationLog;

  constructor(
    conn: C,
    log: MigrationLog,
  ) {
    this.conn = conn;
    this.log = log;
  }

  /** `SELECT COUNT(*) > 0 FROM pragma_table_info(?1) WHERE name = ?2`。 */
  columnExists(table: string, column: string): boolean {
    return db(() => this.conn.pluck<number>('SELECT COUNT(*) > 0 FROM pragma_table_info(?1) WHERE name = ?2', [table, column]) === 1);
  }

  tableExists(table: string): boolean {
    return db(() => this.conn.pluck<number>("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)", [table]) === 1);
  }

  indexExists(index: string): boolean {
    return db(() => this.conn.pluck<number>("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='index' AND name=?1)", [index]) === 1);
  }

  triggerExists(trigger: string): boolean {
    return db(
      () => this.conn.pluck<number>("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?1)", [trigger]) === 1,
    );
  }

  /** `add_column_if_missing`：表不存在或列已存在返回 false。 */
  addColumnIfMissing(table: string, column: string, definition: string): boolean {
    if (!this.tableExists(table)) return false;
    if (this.columnExists(table, column)) return false;
    db(
      () => this.conn.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`),
      (e) => `为 ${table} 添加 ${column} 列失败: ${e}`,
    );
    return true;
  }

  ensureRefineryHistoryTable(): void {
    if (this.tableExists('refinery_schema_history')) return;
    db(() =>
      this.conn.run(
        `CREATE TABLE IF NOT EXISTS refinery_schema_history (
                version INTEGER PRIMARY KEY,
                name TEXT,
                applied_on TEXT,
                checksum TEXT
            )`,
      ),
    );
  }

  /** `is_migration_recorded`：查询失败（如表不存在）按 false 处理（Rust `unwrap_or(false)`）。 */
  isMigrationRecorded(version: number): boolean {
    try {
      return this.conn.pluck<number>('SELECT EXISTS(SELECT 1 FROM refinery_schema_history WHERE version = ?1)', [version]) === 1;
    } catch (error) {
      this.log('debug', 'is_migration_recorded query failed; treating as not recorded', { version, error: errorText(error) });
      return false;
    }
  }

  /** `mark_migration_complete`：按 runner 中该版本的 name/checksum 写入 history（INSERT OR IGNORE）。 */
  markMigrationComplete(runner: Runner, version: number): void {
    const migration = runner.getMigrations().find((m) => m.version === version);
    if (migration === undefined) {
      this.log('warn', `⚠️ [PreRepair] 未找到版本 ${version} 的迁移定义，跳过标记`);
      return;
    }
    db(
      () =>
        this.conn.run(
          `INSERT OR IGNORE INTO refinery_schema_history (version, name, applied_on, checksum)
                     VALUES (?1, ?2, ?3, ?4)`,
          [version, migration.name, chronoRfc3339Now(), migration.checksum.toString()],
        ),
      (e) => `标记迁移 V${version} 为已完成失败: ${e}`,
    );
    this.log('info', `✅ [PreRepair] 已标记迁移 V${version}_${migration.name} 为已完成`);
  }

  /** `replay_migration_without_alter_add_columns`。 */
  replayMigrationWithoutAlterAddColumns(sql: string, version: number): void {
    const replay = sqlWithoutAlterAddColumns(sql);
    if (rustTrim(replay).length === 0) return;
    db(
      () => this.conn.exec(replay),
      (e) => `恢复未记录迁移 V${version} 的非 ALTER SQL 失败: ${e}`,
    );
  }

  /** `ensure_change_log_table`。 */
  ensureChangeLogTable(dbName: string, changeLogSql: string, coreTable: string): void {
    const CHANGE_LOG_VERSION = 20260131;
    if (this.isMigrationRecorded(CHANGE_LOG_VERSION) && !this.tableExists('__change_log')) {
      this.log('info', `🔧 [PreRepair] ${dbName}: V${CHANGE_LOG_VERSION} 已记录但 __change_log 表不存在，重新执行幂等 SQL`);
      db(
        () => this.conn.exec(changeLogSql),
        (e) => `重新执行 ${dbName} V20260131 SQL 失败: ${e}`,
      );
    }
    if (this.tableExists(coreTable) && !this.tableExists('__change_log')) {
      this.log('info', `🔧 [PreRepair] ${dbName}: 核心表存在但 __change_log 缺失，补齐`);
      db(
        () => this.conn.exec(changeLogSql),
        (e) => `补齐 ${dbName} __change_log 表失败: ${e}`,
      );
    }
  }

  /**
   * Ensures a pre-existing legacy `__sync_conflicts` table matches the canonical
   * schema and has no duplicate unresolved `(table_name, record_id, side, data_hash)`
   * rows before `CREATE UNIQUE INDEX idx__sync_conflicts_dedup` executes.
   */
  ensureSyncConflictsUpgradeSafety(dbName: string): void {
    if (!this.tableExists('__sync_conflicts')) return;
    const columnRows = db(
      () => this.conn.all<{ name: unknown }>("PRAGMA table_info('__sync_conflicts')"),
      (e) => `读取 ${dbName} __sync_conflicts 表结构失败: ${e}`,
    );
    const columns = new Set(columnRows.map((row) => String(row.name)));
    const hasCoreColumns = SYNC_CONFLICTS_CORE_COLUMNS.every((col) => columns.has(col));

    if (hasCoreColumns) {
      for (const [column, definition] of SYNC_CONFLICTS_OPTIONAL_COLUMNS) {
        if (!columns.has(column) && this.addColumnIfMissing('__sync_conflicts', column, definition)) {
          this.log('info', `[PreRepair] ${dbName}: added missing __sync_conflicts.${column} column`);
        }
      }
      if (this.indexExists('idx__sync_conflicts_dedup')) return;
      const removed = db(
        () =>
          this.conn.run(
            `DELETE FROM __sync_conflicts
             WHERE resolved_at IS NULL
               AND EXISTS (
                 SELECT 1 FROM __sync_conflicts newer
                 WHERE newer.resolved_at IS NULL
                   AND newer.table_name = __sync_conflicts.table_name
                   AND newer.record_id = __sync_conflicts.record_id
                   AND newer.side = __sync_conflicts.side
                   AND newer.data_hash = __sync_conflicts.data_hash
                   AND newer.id > __sync_conflicts.id
               )`,
          ).changes,
        (e) => `清理 ${dbName} __sync_conflicts 重复未解决冲突行失败: ${e}`,
      );
      if (removed > 0) {
        this.log(
          'info',
          `[PreRepair] ${dbName}: deduplicated ${removed} unresolved __sync_conflicts row(s) before creating idx__sync_conflicts_dedup`,
        );
      }
      return;
    }

    const migrated = db(
      () => {
        const fallbackDetectedAt = chronoRfc3339Now();
        const deduped = new Map<
          string,
          {
            tableName: string;
            recordId: string;
            side: 'local' | 'cloud';
            dataJson: string;
            dataHash: string;
            winningDeviceId: string | null;
            losingDeviceId: string | null;
            detectedAt: string;
          }
        >();

        if (
          columns.has('table_name')
          && columns.has('record_id')
          && (columns.has('local_data') || columns.has('remote_data') || columns.has('cloud_data'))
        ) {
          const orderClause = columns.has('id') ? ' ORDER BY id ASC' : '';
          const legacyRows = this.conn.all<Record<string, SqlValue>>(
            `SELECT * FROM __sync_conflicts${orderClause}`,
          );
          for (const row of legacyRows) {
            if (isResolvedLegacyConflictRow(row, columns)) continue;
            const tableName = typeof row.table_name === 'string' ? row.table_name.trim() : '';
            const recordId =
              row.record_id !== null && row.record_id !== undefined ? String(row.record_id).trim() : '';
            if (!tableName || !recordId) continue;

            const detectedAt =
              pickNonEmptyString(row.detected_at, row.created_at, row.timestamp) ?? fallbackDetectedAt;
            const winningDeviceId = pickNonEmptyString(row.winning_device_id);
            const losingDeviceId = pickNonEmptyString(row.losing_device_id);

            const candidates: Array<readonly ['local' | 'cloud', string]> = [];
            const localJson = columns.has('local_data') ? pickNonEmptyString(row.local_data) : null;
            if (localJson !== null) candidates.push(['local', localJson]);
            const cloudJson = pickNonEmptyString(
              columns.has('remote_data') ? row.remote_data : null,
              columns.has('cloud_data') ? row.cloud_data : null,
            );
            if (cloudJson !== null) candidates.push(['cloud', cloudJson]);

            for (const [side, dataJson] of candidates) {
              const dataHash = sha256HexSync(dataJson).slice(0, 32);
              const key = `${tableName}\u0000${recordId}\u0000${side}\u0000${dataHash}`;
              deduped.set(key, {
                tableName,
                recordId,
                side,
                dataJson,
                dataHash,
                winningDeviceId,
                losingDeviceId,
                detectedAt,
              });
            }
          }
        }

        this.conn.exec('SAVEPOINT __sync_conflicts_upgrade');
        try {
          this.conn.exec(`DROP TABLE IF EXISTS ${SYNC_CONFLICTS_UPGRADE_TMP_TABLE}`);
          this.conn.exec(CREATE_SYNC_CONFLICTS_TEMP_SQL);
          for (const entry of deduped.values()) {
            this.conn.run(
              `INSERT INTO ${SYNC_CONFLICTS_UPGRADE_TMP_TABLE}
                 (table_name, record_id, side, data_json, data_hash, winning_device_id, losing_device_id, detected_at, resolved_at, resolution)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, NULL)`,
              [
                entry.tableName,
                entry.recordId,
                entry.side,
                entry.dataJson,
                entry.dataHash,
                entry.winningDeviceId,
                entry.losingDeviceId,
                entry.detectedAt,
              ],
            );
          }
          this.conn.exec('DROP TABLE __sync_conflicts');
          this.conn.exec(`ALTER TABLE ${SYNC_CONFLICTS_UPGRADE_TMP_TABLE} RENAME TO __sync_conflicts`);
          this.conn.exec('RELEASE SAVEPOINT __sync_conflicts_upgrade');
        } catch (error) {
          try {
            this.conn.exec('ROLLBACK TO SAVEPOINT __sync_conflicts_upgrade');
            this.conn.exec('RELEASE SAVEPOINT __sync_conflicts_upgrade');
          } catch (rollbackError) {
            this.log('warn', `[PreRepair] ${dbName}: rollback of __sync_conflicts upgrade savepoint failed`, {
              error: errorText(rollbackError),
            });
          }
          throw error;
        }
        return deduped.size;
      },
      (e) => `重建 ${dbName} 旧版 __sync_conflicts 表失败: ${e}`,
    );

    this.log(
      'info',
      `[PreRepair] ${dbName}: rebuilt incompatible legacy __sync_conflicts table (migrated ${migrated} unresolved row(s))`,
    );
  }

  /** `conn.execute(sql, [])` 包装成 `MigrationError::Database`（可选自定义文案）。 */
  execute(sql: string, wrap?: (e: string) => string): void {
    db(() => this.conn.run(sql), wrap);
  }

  /** `conn.execute_batch(sql)` 包装。 */
  executeBatch(sql: string, wrap?: (e: string) => string): void {
    db(() => this.conn.exec(sql), wrap);
  }

  /** `PRAGMA foreign_keys` 当前值（读取失败按 0，Rust `unwrap_or(0)`）。 */
  foreignKeysValue(): number {
    try {
      return Number(this.conn.pragmaValue('foreign_keys'));
    } catch (error) {
      this.log('debug', 'PRAGMA foreign_keys read failed; treating as 0', { error: errorText(error) });
      return 0;
    }
  }
}

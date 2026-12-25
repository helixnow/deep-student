/**
 * 移动端迁移：与桌面同一份 refinery 实现（可移植核心 `host/platform/storage/migration/refinery-core.ts`）、
 * 同一份 SQL 文本（外壳按文件原文注入），因此 `refinery_schema_history` 的 version / name / checksum
 * 与桌面逐行相同。
 *
 * 桌面 `MigrationCoordinator.migrateDatabase` 对**新库**的有效步骤是：以 `plain` profile 开连接 →
 * `PRAGMA foreign_keys = ON` → `ensureRefineryHistoryTable`（决定 history 表的 DDL 文本）→ refinery
 * Runner（`grouped=false`、不中止 divergent/missing）→ 契约 verifier → schema 指纹 → 关闭。
 * 移动端复用前四步的桌面实现；升级前只读核对旧库已有的当前版本指纹，不新建或重设指纹。
 * 旧库按首迁移契约接纳 baseline，并在事务内安全重放已有 ALTER 列，保留原 SQL checksum。
 * 校验之后与桌面一样对 mistakes 补 `pending_memory_candidates`（RF-W07-pending-memory-candidates-schema）：
 * 不写 refinery 历史，失败只记 warn，迁移照常成功。
 * 失败文本与桌面 `migrateOpened` 相同（`MigrationError` 的 Display）：Runner 失败为 `Refinery error: …`，
 * 契约校验为 `Verification failed for migration N: …`，history 查询与 PRAGMA 失败为 `Database error: …`。
 */
import type { CoordinatedDatabaseName, DatabaseMigrationReport } from '../storage/api.ts';
import type { MigrationDef, MigrationDefSpec } from '../storage/migration/definitions.ts';
import { CHAT_V2_MIGRATIONS } from '../storage/migration/definitions/chat_v2.ts';
import { LLM_USAGE_MIGRATIONS } from '../storage/migration/definitions/llm_usage.ts';
import { MISTAKES_MIGRATIONS_LIST } from '../storage/migration/definitions/mistakes.ts';
import { VFS_MIGRATIONS } from '../storage/migration/definitions/vfs.ts';
import { MigrationError, errorText } from '../storage/migration/errors.ts';
import { RepairHelpers, type MigrationLog } from '../storage/migration/helpers.ts';
import {
  DEFAULT_MIGRATION_TABLE_NAME, RefineryError, Runner, chronoRfc3339Now, migrationsFromSqlFiles, type Migration, type RefineryConnection,
} from '../storage/migration/refinery-core.ts';
import { MigrationVerifier, type VerifierConnection } from '../storage/migration/verifier.ts';
import { ensurePendingMemoryCandidatesSchema } from '../storage/pending-memory-candidates-schema.ts';
import { parseAlterAddColumns, splitSqlStatements } from '../storage/migration/sql-text.ts';
import type { MobileConnection } from './connection.ts';
import { verifyRecordedSchema, type FingerprintScratch } from './recorded-schema.ts';

const CONTRACTS: Record<CoordinatedDatabaseName, readonly MigrationDefSpec[]> = {
  vfs: VFS_MIGRATIONS,
  chat_v2: CHAT_V2_MIGRATIONS,
  mistakes: MISTAKES_MIGRATIONS_LIST,
  llm_usage: LLM_USAGE_MIGRATIONS,
};

function migrationDef(spec: MigrationDefSpec, sql: string): MigrationDef {
  return {
    refineryVersion: spec.refineryVersion,
    name: spec.name,
    sql,
    expectedTables: spec.expectedTables ?? [],
    expectedColumns: spec.expectedColumns ?? [],
    expectedIndexes: spec.expectedIndexes ?? [],
    expectedQueries: spec.expectedQueries ?? [],
    idempotent: spec.idempotent ?? false,
  };
}

/** = Rust `DatabaseId::all_ordered()`（桌面 coordinator 的迁移顺序）。 */
export const MOBILE_MIGRATION_ORDER: readonly CoordinatedDatabaseName[] = ['vfs', 'llm_usage', 'chat_v2', 'mistakes'];

function filename(spec: MigrationDefSpec): string {
  return spec.file.slice(spec.file.lastIndexOf('/') + 1);
}

/** 插件隔离代理只透传按名称读取，Object.keys 可能为空。此时必须按契约清单取回原始 SQL。 */
export function mobileMigrationNames(id: CoordinatedDatabaseName, files: Readonly<Record<string, string>>): string[] {
  const names = Object.keys(files);
  return names.length ? names : CONTRACTS[id].map(filename);
}

/** `embed_migrations!` 等价：文件名 → `Migration`，筛选与按版本稳定排序同桌面 `loadSqlMigrations`。 */
export function migrationsFromSources(files: Readonly<Record<string, string>>, id?: CoordinatedDatabaseName): Migration[] {
  const names = id ? mobileMigrationNames(id, files) : Object.keys(files);
  return migrationsFromSqlFiles(names.sort().map(name => {
    const sql = files[name];
    if (sql === undefined) throw new Error(`${id}: migration file ${name} is not bundled`);
    return { name, sql };
  }));
}

/** 桌面 coordinator / helpers 的 `db()`：SQL 失败记为 `MigrationError.database`。 */
function db<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof MigrationError) throw error;
    throw MigrationError.database(errorText(error), error);
  }
}

/** SQLite 在 prepare 时就解析表名，不能用同一条 CASE 查询兼容没有历史表的旧库。 */
export function currentMobileVersion(conn: Pick<VerifierConnection, 'pluck'>): number {
  const exists = conn.pluck<number>(
    `SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='${DEFAULT_MIGRATION_TABLE_NAME}' COLLATE NOCASE)`,
  ) === 1;
  return exists ? (conn.pluck<number | null>(`SELECT MAX(version) FROM ${DEFAULT_MIGRATION_TABLE_NAME}`) ?? 0) : 0;
}

function appliedCount(conn: MobileConnection): number {
  return db(() => {
    const exists = conn.pluck<number>(
      `SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='${DEFAULT_MIGRATION_TABLE_NAME}' COLLATE NOCASE)`,
    ) === 1;
    return exists ? (conn.pluck<number>(`SELECT COUNT(*) FROM ${DEFAULT_MIGRATION_TABLE_NAME}`) ?? 0) : 0;
  });
}

/** Runner 容忍历史差异。按桌面规则先核对非 baseline 的版本身份和同名旧 checksum，保留原始记录。 */
function checkHistory(
  id: CoordinatedDatabaseName,
  conn: VerifierConnection & RefineryConnection,
  runner: Runner,
  contracts: readonly MigrationDef[],
): void {
  const migrations = runner.getMigrations();
  for (const recorded of runner.getAppliedMigrations(conn)) {
    const migration = migrations.find(m => m.version === recorded.version);
    if (!migration || recorded.equals(migration) || recorded.checksum === 0n) continue;
    if (recorded.name !== migration.name) {
      throw MigrationError.database(`${id}: refinery 迁移历史 V${recorded.version} 名称不匹配，拒绝升级`);
    }
    const contract = contracts.find(s => s.refineryVersion === recorded.version);
    if (contract) {
      MigrationVerifier.verify(conn, contract);
    } else {
      throw new MigrationError({
        kind: 'ChecksumMismatch',
        version: recorded.version,
        expected: migration.checksum.toString(),
        actual: recorded.checksum.toString(),
      });
    }
  }
}

/** 复用 Runner 实际选出的步骤，不从可能已被触发器改写的历史行推断本次应写的版本。 */
class MobileRunner extends Runner {
  pending: readonly Migration[] = [];

  override getUnappliedMigrations(conn: RefineryConnection): Migration[] {
    const pending = super.getUnappliedMigrations(conn);
    this.pending = pending;
    return pending;
  }
}

/** 启动升级与恢复预检共用相同的随包 SQL、历史身份和只读指纹校验。 */
export function prepareMobileMigrations(
  id: CoordinatedDatabaseName,
  conn: VerifierConnection & RefineryConnection,
  files: Readonly<Record<string, string>>,
  fromVersion: number,
  hasHistory: boolean,
  openScratch: (() => FingerprintScratch) | undefined,
  log?: MigrationLog,
) {
  const migrations = migrationsFromSources(files, id);
  const latest = migrations.at(-1)?.version;
  if (latest === undefined) throw new Error(`${id}: no migrations bundled`);
  if (fromVersion > latest) {
    throw MigrationError.database(`${id}: 迁移历史 V${fromVersion} 高于当前支持的 V${latest}，拒绝升级`);
  }
  // 缺失中间文件时不能越过它写入更高版本，否则修复安装后 Runner 会跳过这个断点。
  const contracts = CONTRACTS[id].filter(spec => spec.refineryVersion <= latest).map(spec => {
    const sql = files[filename(spec)];
    if (sql === undefined) throw new Error(`${id}: migration file ${spec.file} is not bundled`);
    return migrationDef(spec, sql);
  });
  const runner = new MobileRunner(migrations, {
    grouped: false,
    abortDivergent: false,
    abortMissing: false,
    log: (level, message) => log?.(level, `[refinery] ${message}`),
  });
  const verifyFingerprint = (version: number) => db(() => verifyRecordedSchema(conn, id, version, contracts, openScratch));
  if (hasHistory) {
    checkHistory(id, conn, runner, contracts);
    verifyFingerprint(fromVersion);
  }
  return { runner, contracts, latest, verifyFingerprint };
}

interface HistoryRow {
  readonly version: number;
  readonly name: string;
  readonly applied_on: string;
  readonly checksum: string;
}

/** 保留已接纳的旧行原文（包括缺口、零校验和同名漂移）。changes 不包含触发器的副作用。 */
function createHistoryCheck(id: CoordinatedDatabaseName, conn: MobileConnection) {
  const read = () => conn.all<HistoryRow>(
    `SELECT version, name, applied_on, checksum FROM ${DEFAULT_MIGRATION_TABLE_NAME} ORDER BY version ASC;`,
  );
  let expected = db(read);
  return (migration: Migration, appliedOn: string) => {
    const { version, name, checksum } = migration;
    const next = [...expected, { version, name, applied_on: appliedOn, checksum: checksum.toString() }]
      .sort((a, b) => a.version - b.version);
    const rows = read();
    if (rows.length !== next.length || rows.some((row, index) => {
      const wanted = next[index]!;
      return row.version !== wanted.version || row.name !== wanted.name
        || row.applied_on !== wanted.applied_on || row.checksum !== wanted.checksum;
    })) {
      throw MigrationError.database(`${id}: V${version} 迁移历史与预期不符，取消本次迁移`);
    }
    return () => {
      expected = next;
    };
  };
}

/** 与 markMigrationComplete 使用相同的时间格式，但需在提交前连同写入的时间戳一起验证。 */
function adoptBaseline(conn: MobileConnection, initial: Migration, checkAppend: ReturnType<typeof createHistoryCheck>): void {
  db(() => {
    const appliedOn = chronoRfc3339Now();
    conn.begin('deferred');
    try {
      const inserted = conn.run(
        `INSERT OR IGNORE INTO ${DEFAULT_MIGRATION_TABLE_NAME} (version, name, applied_on, checksum) VALUES (?, ?, ?, ?)`,
        [initial.version, initial.name, appliedOn, initial.checksum.toString()],
      );
      if (inserted.changes !== 1) throw new Error(`V${initial.version}: 未写入迁移历史，取消本次迁移`);
      const confirm = checkAppend(initial, appliedOn);
      conn.commit();
      confirm();
    } catch (error) {
      conn.rollback();
      throw error;
    }
  });
}

/** 不把无法识别的非空旧表交给会重建表的兼容修复。 */
function prepareSyncConflicts(id: CoordinatedDatabaseName, helpers: RepairHelpers<MobileConnection>): void {
  if (!helpers.tableExists('__sync_conflicts')) return;
  const conn = helpers.conn;
  const columns = new Set(conn.all<{ name: string }>("PRAGMA table_info('__sync_conflicts')").map(c => c.name));
  const current = ['id', 'table_name', 'record_id', 'side', 'data_json', 'resolved_at'].every(name => columns.has(name));
  const legacy = columns.has('table_name') && columns.has('record_id')
    && ['local_data', 'remote_data', 'cloud_data'].some(name => columns.has(name));
  if (!current && !legacy && conn.pluck('SELECT 1 FROM __sync_conflicts LIMIT 1')) {
    throw MigrationError.database(`${id}: 无法安全转换非空的旧版 __sync_conflicts 表`);
  }
  helpers.ensureSyncConflictsUpgradeSafety(id);
}

/** 在给定连接上把一个库迁移到最新版本。 */
export function migrateMobileDatabase(
  id: CoordinatedDatabaseName,
  conn: MobileConnection,
  files: Readonly<Record<string, string>>,
  log?: MigrationLog,
  openScratch?: () => FingerprintScratch,
): DatabaseMigrationReport {
  const started = Date.now();
  const fromVersion = db(() => currentMobileVersion(conn));
  const before = appliedCount(conn);
  let toVersion = fromVersion;
  let committed = 0;
  const recordCommitted = (applied: readonly Migration[]) => {
    committed += applied.length;
    for (const migration of applied) toVersion = Math.max(toVersion, migration.version);
  };
  const readProgress = () => {
    toVersion = db(() => currentMobileVersion(conn));
    committed = Math.max(0, appliedCount(conn) - before);
  };
  try {
    try {
      conn.exec('PRAGMA foreign_keys = ON');
    } catch (error) {
      throw MigrationError.database(`启用外键约束失败: ${errorText(error)}`, error);
    }
    const helpers = new RepairHelpers(conn, (level, message) => log?.(level, message));
    const { runner, contracts, latest, verifyFingerprint } = prepareMobileMigrations(id, conn, files, fromVersion, before > 0, openScratch, log);
    const conflictUpgrade = contracts.find(spec => spec.name === 'sync_conflicts');
    helpers.ensureRefineryHistoryTable();
    const checkAppend = createHistoryCheck(id, conn);
    // Legacy 0.15 databases may have only plugin-specific history (or none).
    // Adopt the initial schema only if its actual contract is satisfied, as on desktop.
    const first = contracts[0];
    if (before === 0 && first !== undefined) {
      let baselineReady = false;
      try {
        MigrationVerifier.verify(conn, first);
        baselineReady = true;
      } catch (error) {
        if (!(error instanceof MigrationError) || error.detail.kind !== 'VerificationFailed') throw error;
      }
      if (baselineReady) {
        const initial = runner.getMigrations().find(m => m.version === first.refineryVersion);
        if (!initial) throw MigrationError.database(`${id}: 未找到初始迁移 V${first.refineryVersion}`);
        adoptBaseline(conn, initial, checkAppend);
        readProgress();
      }
    }
    try {
      let step = 0;
      const applied = runner.run({
        all: (sql, params) => conn.all(sql, params),
        begin: behavior => conn.begin(behavior),
        commit: () => {
          // 建表和读取历史的事务结束后才有执行计划。grouped=false 时其后每个事务对应一步。
          const migration = runner.pending[step];
          if (migration) {
            if (!migration.appliedOn) throw new Error(`${id}: V${migration.version} 缺少迁移时间`);
            const confirm = checkAppend(migration, migration.appliedOn);
            conn.commit();
            confirm();
            step++;
            return;
          }
          conn.commit();
        },
        rollback: () => conn.rollback(),
        exec: sql => {
          // Runner 单独发送历史 INSERT。旧库触发器可用 RAISE(IGNORE) 静默跳过它，须在提交 DDL 前发现。
          if (sql.startsWith(`INSERT INTO ${DEFAULT_MIGRATION_TABLE_NAME} `)) {
            if (conn.run(sql).changes !== 1) throw new Error(`${id}: 未写入迁移历史，取消本次迁移`);
            return;
          }
          // 旧表转换、去重与本次 SQL、历史写入共用一个事务。其他库和已完成的版本不触碰旧表。
          if (sql === conflictUpgrade?.sql) prepareSyncConflicts(id, helpers);
          // A legacy migration can have only some columns present. Skip only the
          // existing ADDs, not the remaining columns, indexes or data backfills.
          // This runs inside Runner's SQL + history transaction and never changes
          // the migration object/checksum written to refinery_schema_history.
          if (parseAlterAddColumns(sql).length === 0) {
            conn.exec(sql);
            return;
          }
          for (const statement of splitSqlStatements(sql)) {
            const add = parseAlterAddColumns(statement)[0];
            if (add && helpers.columnExists(add[0], add[1])) continue;
            conn.exec(statement);
          }
        },
      });
      recordCommitted(applied);
    } catch (error) {
      if (error instanceof RefineryError && error.report) recordCommitted(error.report);
      throw new MigrationError({ kind: 'Refinery', detail: errorText(error) }, { cause: error });
    }
    readProgress();
    if (toVersion !== latest) {
      throw MigrationError.database(`${id}: 迁移结束时版本为 V${toVersion}，预期 V${latest}`);
    }
    for (const contract of contracts) MigrationVerifier.verify(conn, contract);
    if (toVersion !== fromVersion) verifyFingerprint(toVersion);
  } catch (error) {
    // 回读也失败时保留 Runner 报告中已提交的事务，原始错误仍是失败原因。
    try {
      readProgress();
    } catch (progressError) {
      log?.('warn', `[Migration] Failed to read ${id} migration progress: ${errorText(progressError)}`);
    }
    return { id, fromVersion, toVersion, appliedCount: committed, success: false, durationMs: Date.now() - started, error: errorText(error) };
  }
  if (id === 'mistakes') repairPendingMemoryCandidates(conn, log);
  return { id, fromVersion, toVersion, appliedCount: committed, success: true, durationMs: Date.now() - started, error: null };
}

/** 同桌面 `MigrationCoordinator.repairPendingMemoryCandidates`（同一条日志文本）。 */
function repairPendingMemoryCandidates(conn: MobileConnection, log?: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void): void {
  try {
    const repair = ensurePendingMemoryCandidatesSchema(conn);
    if (repair !== 'none') log?.('info', `[Migration] pending_memory_candidates schema repaired: ${repair}`);
  } catch (error) {
    log?.('warn', `[Migration] pending_memory_candidates schema repair failed; memory candidates stay unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

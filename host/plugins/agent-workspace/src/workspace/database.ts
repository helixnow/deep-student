// workspace/database.rs —— 动态 `ws_<id>.db` 的创建、迁移、维护屏障与删除。
//
// 连接由 F3 存储服务打开（`OpenFileOptions.profile = 'workspace'`：foreign_keys=ON、
// journal_mode=WAL、busy_timeout=5000）；本模块只做 id 校验、schema 应用、损坏库
// 收敛与物理删除意图日志。
import * as fs from 'node:fs';
import path from 'node:path';
import type { SqlExecutor } from '../../../../platform/storage/api.ts';
import { WorkspaceSchemaVersionError } from '../../../../platform/storage/workspace-schema-version.ts';
import { withWorkspaceProbe } from '../../../../platform/storage/workspace-probe.node.ts';
import { silentWorkspaceLogger, type WorkspaceLogger } from './logger.ts';
import {
  cancelReadyWorkspaceDeletion,
  prepareWorkspaceDeletion, recoverWorkspaceDeletions, finishWorkspaceDeletion,
} from '../../../../platform/storage/file-deletion-queue.ts';
import { readyOrPublishedDeletionExists, workspaceIndexExists } from '../../repository/chat-v2-repository.ts';
import {
  applyWorkspaceSchema, checkpointTruncate, errorMessage, migrateWorkspaceSchema, quickCheck, readUserVersion,
  configureDeletionJournal, enableDeletionJournalForeignKeys, workspaceOwner, withWorkspaceRecoveryLock,
} from '../../repository/schema.ts';
import { orderedNowEpochNanos } from '../../../../platform/time/index.ts';

/** workspace_id 允许的最大长度（`ws_{ULID}` ≈ 29 字符）。 */
export const WORKSPACE_ID_MAX_LEN = 128;

/** 打开数据库文件的注入点（产线 = ctx.storage.openFile，测试 = node:sqlite 适配器）。 */
export interface WorkspaceStoreIo {
  open(dbPath: string, mustExist?: boolean): SqlExecutor;
  openReadOnly?(dbPath: string): SqlExecutor;
  /** Existing database only. Do not initialize it or switch its journal mode. */
  openForRecovery?(dbPath: string): SqlExecutor;
  close?(db: SqlExecutor): void;
}

/**
 * P0 安全：workspace_id 会被直接拼进数据库文件名（`ws_{id}.db`），
 * 必须先做白名单校验（1..=128 个 `[A-Za-z0-9_-]`）。
 */
export function validateWorkspaceId(workspaceId: string): void {
  const length = Buffer.byteLength(workspaceId, 'utf8');
  if (length === 0 || length > WORKSPACE_ID_MAX_LEN) {
    throw new Error(`Invalid workspace_id length ${length} (expected 1..=${WORKSPACE_ID_MAX_LEN})`);
  }
  if (!/^[A-Za-z0-9_-]+$/.test(workspaceId)) {
    throw new Error(`Invalid workspace_id ${JSON.stringify(workspaceId)}: only [A-Za-z0-9_-] characters are allowed`);
  }
}

/** Only a positive corruption diagnosis permits removal without a version. */
function isCorruptDatabase(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const detail = error.cause instanceof Error ? error.cause : error;
  const { sqliteCode, code, errcode } = detail as Error & { sqliteCode?: string; code?: string; errcode?: number };
  return sqliteCode === 'SQLITE_NOTADB' || sqliteCode === 'SQLITE_CORRUPT'
    || code === 'SQLITE_NOTADB' || code === 'SQLITE_CORRUPT'
    || (code === 'ERR_SQLITE_ERROR' && (errcode === 26 || errcode === 11));
}

const suffixes = ['-journal', '-wal', '-shm', ''] as const;

function fileIdentity(file: string) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error('Workspace database and journals must be regular files');
  return { object: [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':'), changed: stat.ctimeNs };
}

function workspaceFiles(dbPath: string) {
  return suffixes.map(suffix => ({ path: dbPath + suffix, suffix, identity: fileIdentity(dbPath + suffix) }));
}

function assertUnchanged(files: ReturnType<typeof workspaceFiles>, healthy = false): void {
  if (files.some(file => {
    // SQLite readers maintain shared-memory marks and may touch WAL metadata.
    if (healthy && file.suffix === '-shm') return false;
    const current = fileIdentity(file.path);
    return current?.object !== file.identity?.object
      || (!(healthy && file.suffix === '-wal') && current?.changed !== file.identity?.changed);
  })) {
    throw new WorkspaceSchemaVersionError('Workspace database changed during user_version or integrity check');
  }
}

function archiveDamagedWorkspace(dbPath: string, files: ReturnType<typeof workspaceFiles>): void {
  assertUnchanged(files);
  const backup = dbPath + '.bak-' + orderedNowEpochNanos();
  const moved: { source: string; target: string }[] = [];
  try {
    for (const file of files) {
      if (!file.identity) continue;
      const target = backup + file.suffix.replace('-', '.');
      // Reserve the destination, then check the object actually moved. A
      // replacement at the source must never be removed by a stale unlink.
      fs.closeSync(fs.openSync(target, 'wx'));
      try { fs.renameSync(file.path, target); }
      catch (error) { fs.unlinkSync(target); throw error; }
      moved.push({ source: file.path, target });
      if (fileIdentity(target)?.object !== file.identity.object) throw new Error('Workspace changed during archival');
    }
    if (files.some(file => fileIdentity(file.path))) throw new Error('Workspace replaced during archival');
  } catch (error) {
    const main = moved.find(move => move.source === dbPath);
    const expected = files.find(file => file.path === dbPath)!.identity;
    // Once the diagnosed database has moved, its journals must stay beside it.
    // If a replacement was moved instead, only return that replacement.
    if (main && fileIdentity(main.target)?.object === expected?.object) throw error;
    for (const { source, target } of moved.reverse()) {
      if (source !== dbPath && fileIdentity(dbPath)?.object !== expected?.object) break;
      // Linking is atomic and fails if another process has reclaimed the name.
      fs.linkSync(target, source);
      fs.unlinkSync(target);
    }
    throw error;
  }
}

function probeWorkspace(io: WorkspaceStoreIo, dbPath: string, checkIntegrity = false,
  confirm?: { diagnostic: string; files: ReturnType<typeof workspaceFiles> }): string | null {
  const label = path.basename(dbPath);
  try {
    return withWorkspaceProbe(dbPath, label, (file, mode) => {
      // A copy has no lock on the original. A live WAL reader cannot exclude writers.
      if (confirm && mode !== 'standalone') throw new Error('Cannot confirm damage on an idle workspace database');
      const probe = io.openReadOnly && mode !== 'copy' ? io.openReadOnly(file) : io.open(file, true);
      try {
        readUserVersion(probe, label);
        const result = checkIntegrity ? quickCheck(probe) : null;
        if (!confirm) return result;
        if (result !== confirm.diagnostic) throw new Error('Workspace diagnosis changed');
      } finally { io.close?.(probe); }

      if (!io.openForRecovery || !io.openReadOnly || !io.close) throw new Error('Workspace recovery is unavailable');
      assertUnchanged(confirm.files);
      const guard = io.openForRecovery(file);
      try {
        return withWorkspaceRecoveryLock(guard, () => {
          readUserVersion(guard, label);
          if (quickCheck(guard) !== confirm.diagnostic) throw new Error('Workspace diagnosis changed');
          archiveDamagedWorkspace(dbPath, confirm.files);
          return confirm.diagnostic;
        });
      } finally { io.close(guard); }
    }, { copyStandaloneWal: checkIntegrity });
  } catch (error) {
    if (error instanceof WorkspaceSchemaVersionError || isCorruptDatabase(error)) throw error;
    // A locked or temporarily unreadable database must not look like a missing workspace.
    throw new WorkspaceSchemaVersionError(`无法检查工作区数据库 ${label} 的 user_version: ${errorMessage(error)}`, { cause: error });
  }
}

function checkBorrowedVersion(db: SqlExecutor, dbPath: string): void {
  try { readUserVersion(db, path.basename(dbPath)); }
  catch (error) {
    if (error instanceof WorkspaceSchemaVersionError) throw error;
    throw new WorkspaceSchemaVersionError(errorMessage(error), { cause: error });
  }
}

/** 实际连接再次校验，防止探测后文件被替换。 */
function openWorkspace(io: WorkspaceStoreIo, dbPath: string, mustExist: boolean): SqlExecutor {
  const db = io.open(dbPath, mustExist);
  try {
    checkBorrowedVersion(db, dbPath);
    return db;
  } catch (error) {
    io.close?.(db);
    throw error;
  }
}

function openDeletionJournal(io: WorkspaceStoreIo, workspacesDir: string): SqlExecutor | null {
  const activeDir = path.dirname(workspacesDir);
  if (activeDir === workspacesDir) {
    throw new Error(`工作区目录没有父目录，无法定位删除日志: ${workspacesDir}`);
  }
  const chatDb = path.join(activeDir, 'chat_v2.db');
  if (!fs.existsSync(chatDb)) return null;
  let connection: SqlExecutor;
  try {
    connection = io.open(chatDb);
  } catch (error) {
    throw new Error(`Failed to open workspace deletion journal: ${errorMessage(error)}`);
  }
  try {
    try { configureDeletionJournal(connection); } catch (error) {
      throw new Error(`Failed to configure workspace deletion journal: ${errorMessage(error)}`);
    }
    try { enableDeletionJournalForeignKeys(connection); } catch (error) {
      throw new Error(`Failed to enable workspace deletion foreign keys: ${errorMessage(error)}`);
    }
  } catch (error) {
    io.close?.(connection);
    throw error;
  }
  return connection;
}

export class WorkspaceDatabase {
  private db: SqlExecutor | null;
  private maintenance = false;

  private readonly io: WorkspaceStoreIo;
  private readonly workspaceIdValue: string;
  private readonly dbPathValue: string;
  private readonly logger: WorkspaceLogger;

  private constructor(
    io: WorkspaceStoreIo,
    workspaceIdValue: string,
    dbPathValue: string,
    db: SqlExecutor,
    logger: WorkspaceLogger = silentWorkspaceLogger,
  ) {
    this.io = io;
    this.workspaceIdValue = workspaceIdValue;
    this.dbPathValue = dbPathValue;
    this.logger = logger;
    this.db = db;
  }

  static create(
    io: WorkspaceStoreIo,
    workspacesDir: string,
    workspaceId: string,
    logger: WorkspaceLogger = silentWorkspaceLogger,
    mustExist = false,
  ): WorkspaceDatabase {
    validateWorkspaceId(workspaceId);
    const dbPath = path.join(workspacesDir, `ws_${workspaceId}.db`);
    if (mustExist) {
      if (!fs.lstatSync(dbPath, { throwIfNoEntry: false })?.isFile()) throw new Error(`Workspace not found: ${workspaceId}`);
    } else {
      try {
        fs.mkdirSync(workspacesDir, { recursive: true });
      } catch (error) {
        throw new Error(`Failed to create workspaces directory: ${errorMessage(error)}`);
      }
    }

    // 在打开/新建同名数据库前先收敛崩溃遗留的 prepared intent；恢复完成后再
    // 创建同 ID 工作区属于显式重建，应取消尚未发布的旧 tombstone。
    const journal = openDeletionJournal(io, workspacesDir);
    try {
      if (journal) {
        try {
          recoverWorkspaceDeletions(journal, workspacesDir);
        } catch (error) {
          throw new Error(`Failed to recover workspace deletion intent: ${errorMessage(error)}`);
        }
      }
      if (fs.existsSync(dbPath)) {
        const files = mustExist ? undefined : workspaceFiles(dbPath);
        const diagnostic = probeWorkspace(io, dbPath, !mustExist);
        if (files) {
          if (diagnostic !== null && diagnostic !== 'ok') {
            assertUnchanged(files);
            probeWorkspace(io, dbPath, true, { diagnostic, files });
          } else {
            assertUnchanged(files, true);
          }
        }
      }
      if (journal && !mustExist) {
        try {
          cancelReadyWorkspaceDeletion(journal, workspaceId);
        } catch (error) {
          throw new Error(`Failed to cancel recreated workspace deletion: ${errorMessage(error)}`);
        }
      }
    } finally {
      if (journal) io.close?.(journal);
    }

    const db = openWorkspace(io, dbPath, mustExist);
    try {
      // Reading an index entry must not initialize a missing, empty or
      // unrelated database. It also cannot cancel a pending deletion.
      if (mustExist && (quickCheck(db) !== 'ok' || workspaceOwner(db) !== workspaceId)) {
        throw new Error(`Workspace not found: ${workspaceId}`);
      }
      applyWorkspaceSchema(db);
      migrateWorkspaceSchema(db);
      return new WorkspaceDatabase(io, workspaceId, dbPath, db, logger);
    } catch (error) {
      io.close?.(db);
      throw error;
    }
  }

  get workspaceId(): string {
    return this.workspaceIdValue;
  }

  get dbPath(): string {
    return this.dbPathValue;
  }

  getConnection(): SqlExecutor {
    const db = this.openHandle();
    // 任务和睡眠管理器会跨越同步或原地升级，借用时也要检查实际版本。
    checkBorrowedVersion(db, this.dbPathValue);
    return db;
  }

  private openHandle(): SqlExecutor {
    if (this.maintenance) {
      throw new Error('Workspace database is in maintenance mode (backup/restore in progress)');
    }
    if (this.db === null) {
      throw new Error('Failed to get connection: database handle is not open');
    }
    return this.db;
  }

  enterMaintenanceMode(): void {
    if (this.maintenance) throw new Error('工作区数据库已经处于维护模式');
    const db = this.openHandle();
    this.maintenance = true;
    try {
      try {
        readUserVersion(db, path.basename(this.dbPathValue));
        checkpointTruncate(db);
      } catch (error) {
        // An upgraded workspace can be released for rescue, but must not be checkpointed here.
        if (!(error instanceof WorkspaceSchemaVersionError)) {
          throw new Error(`工作区 WAL checkpoint 失败: ${errorMessage(error)}`);
        }
      }
      if (this.io.close) this.io.close(db);
      this.db = null;
      this.logger.info(`[WorkspaceDatabase:${this.workspaceIdValue}] 已进入维护模式`);
    } catch (error) {
      this.maintenance = false;
      throw error;
    }
  }

  isInMaintenanceMode(): boolean {
    return this.maintenance;
  }

  exitMaintenanceMode(): void {
    let db: SqlExecutor;
    try {
      probeWorkspace(this.io, this.dbPathValue);
      db = openWorkspace(this.io, this.dbPathValue, true);
    } catch (error) {
      if (error instanceof WorkspaceSchemaVersionError) throw error;
      throw new Error(`重建工作区连接池失败: ${errorMessage(error)}`);
    }
    this.db = db;
    this.maintenance = false;
    this.logger.info(`[WorkspaceDatabase:${this.workspaceIdValue}] 已退出维护模式`);
  }

  close(): void {
    if (this.db !== null) {
      if (this.io.close) this.io.close(this.db);
      this.db = null;
    }
  }

  static deleteDatabase(io: WorkspaceStoreIo, workspacesDir: string, workspaceId: string): void {
    validateWorkspaceId(workspaceId);
    const dbPath = path.join(workspacesDir, `ws_${workspaceId}.db`);
    if (fs.lstatSync(dbPath, { throwIfNoEntry: false })?.isFile()) {
      try {
        probeWorkspace(io, dbPath);
      } catch (error) {
        if (!isCorruptDatabase(error)) throw error;
      }
    }
    const journal = openDeletionJournal(io, workspacesDir);
    if (!journal) {
      throw new Error('chat_v2.db 不存在，无法持久化工作区删除意图；已拒绝物理删除');
    }

    try {
      try {
        recoverWorkspaceDeletions(journal, workspacesDir);
      } catch (error) {
        throw new Error(`Failed to recover workspace deletion intent: ${errorMessage(error)}`);
      }

      // 重复调用保持幂等：metadata/文件已消失且 journal ready/published 时，不创建第二个 intent。
      if (!fs.existsSync(dbPath)) {
        let metadataExists: boolean;
        try {
          metadataExists = workspaceIndexExists(journal, workspaceId);
        } catch (error) {
          throw new Error(`Failed to inspect workspace metadata: ${errorMessage(error)}`);
        }
        let journalExists: boolean;
        try {
          journalExists = readyOrPublishedDeletionExists(journal, workspaceId);
        } catch (error) {
          throw new Error(`Failed to inspect workspace deletion journal: ${errorMessage(error)}`);
        }
        if (!metadataExists && journalExists) return;
      }

      // 平台端口同一 SAVEPOINT 准备 intent + 删除 index；返回后才进入物理删除。
      let intent;
      try {
        intent = prepareWorkspaceDeletion(journal, workspacesDir, workspaceId);
      } catch (error) {
        throw new Error(`Failed to prepare workspace deletion: ${errorMessage(error)}`);
      }
      try {
        finishWorkspaceDeletion(journal, workspacesDir, intent);
      } catch (error) {
        throw new Error(`Failed to finish workspace deletion: ${errorMessage(error)}`);
      }
    } finally {
      io.close?.(journal);
    }
  }
}

export class WorkspaceDatabaseManager {
  private readonly databases = new Map<string, WorkspaceDatabase>();
  private maintenance = false;

  private readonly io: WorkspaceStoreIo;
  private readonly workspacesDir: string;
  private readonly logger: WorkspaceLogger;

  constructor(
    io: WorkspaceStoreIo,
    workspacesDir: string,
    logger: WorkspaceLogger = silentWorkspaceLogger,
  ) {
    this.io = io;
    this.workspacesDir = workspacesDir;
    this.logger = logger;
  }

  assertAvailable(workspaceId: string): void {
    if (this.maintenance) throw new Error('Workspace databases are in maintenance mode (backup/restore in progress)');
    const db = this.databases.get(workspaceId);
    if (db?.isInMaintenanceMode()) {
      throw new Error(`Workspace database is in maintenance mode: ${workspaceId}`);
    }
    // 其他连接可原地升级。复用当前句柄检查，无需重新打开或迁移工作区。
    db?.getConnection();
  }

  getOrCreate(workspaceId: string, mustExist = false): WorkspaceDatabase {
    this.assertAvailable(workspaceId);
    const existing = this.databases.get(workspaceId);
    if (existing) return existing;
    const db = WorkspaceDatabase.create(this.io, this.workspacesDir, workspaceId, this.logger, mustExist);
    this.databases.set(workspaceId, db);
    return db;
  }

  enterMaintenanceMode(): void {
    if (this.maintenance) throw new Error('工作区数据库已经处于维护模式');
    // An earlier reopen failure must be retried explicitly. Do not close
    // healthy databases or reacquire the global barrier in the meantime.
    for (const db of this.databases.values()) {
      if (db.isInMaintenanceMode()) {
        throw new Error(`Workspace database is in maintenance mode: ${db.workspaceId}`);
      }
    }
    this.maintenance = true;
    const entered: WorkspaceDatabase[] = [];
    try {
      for (const db of this.databases.values()) {
        db.enterMaintenanceMode();
        entered.push(db);
      }
    } catch (error) {
      const failures: unknown[] = [error];
      for (const db of entered) {
        try { db.exitMaintenanceMode(); } catch (rollbackError) { failures.push(rollbackError); }
      }
      this.maintenance = false;
      const message = `工作区无法进入维护模式: ${failures.map(errorMessage).join('; ')}`;
      if (failures.some(failure => failure instanceof WorkspaceSchemaVersionError)) {
        throw new WorkspaceSchemaVersionError(message);
      }
      throw new Error(message);
    }
  }

  exitMaintenanceMode(onRemoved?: (workspaceId: string) => void): void {
    const failures: string[] = [];
    let incompatible = false;
    for (const db of this.databases.values()) {
      if (!db.isInMaintenanceMode()) continue;
      try {
        // Only the original maintenance pass can intentionally remove a
        // workspace. A missing file on retry still belongs to the failed DB.
        if (this.maintenance && !fs.lstatSync(db.dbPath, { throwIfNoEntry: false })) {
          this.databases.delete(db.workspaceId);
          onRemoved?.(db.workspaceId);
          continue;
        }
        db.exitMaintenanceMode();
      } catch (error) {
        if (error instanceof WorkspaceSchemaVersionError) incompatible = true;
        failures.push(`${db.workspaceId}: ${errorMessage(error)}`);
      }
    }
    // Failed handles remain closed and individually locked in the map.
    this.maintenance = false;
    if (failures.length > 0) {
      const message = `工作区无法退出维护模式（失败工作区保持 fail-close）: ${failures.join('; ')}`;
      if (incompatible) throw new WorkspaceSchemaVersionError(message);
      throw new Error(message);
    }
  }

  isInMaintenanceMode(): boolean {
    return this.maintenance;
  }

  /** Rust drops the manager's `Arc` and the pool closes with it; an open handle here would block the file delete on Windows. */
  remove(workspaceId: string): WorkspaceDatabase | undefined {
    this.assertAvailable(workspaceId);
    const db = this.databases.get(workspaceId);
    if (db) {
      this.databases.delete(workspaceId);
      try { db.close(); } catch (error) {
        this.logger.warn(`[WorkspaceDatabase:${workspaceId}] close on remove failed: ${errorMessage(error)}`);
      }
    }
    return db;
  }

  delete(workspaceId: string): void {
    this.remove(workspaceId);
    WorkspaceDatabase.deleteDatabase(this.io, this.workspacesDir, workspaceId);
  }

  /** Plugin unload: Rust drops the manager's pools with the process; here the opener closes its handles. */
  closeAll(): void {
    for (const db of this.databases.values()) {
      try { db.close(); } catch (error) {
        this.logger.warn(`[WorkspaceDatabase:${db.workspaceId}] close on unload failed: ${errorMessage(error)}`);
      }
    }
    this.databases.clear();
  }
}

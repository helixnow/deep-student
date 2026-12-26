/** DataSpaceManager, ported from dstu-storage/src/data_space.rs. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { CryptoPublication } from '../secrets/api.ts';
import { assertDataSpaceRoot, CORE_DATABASES, coreDatabasePath, DataSpace, dirHasData, existingCoreFiles, legacyRootEntryNames, slotFromName, type SlotName, type RestoreCutoverLease } from './locations.ts';
import { atomicWriteBytes, atomicWriteJson, copyPathDurable, errorText, isDirectory, isFile, movePathPreserving, pathsEqual, readJson, removeFileIfExists, removePath, renameSyncWithRetry, syncDirectory, timestampCompact, utcNow } from './data-space-files.ts';
import { storageLog } from './logging.ts';
import { checkSqliteDatabase, type DatabaseCheck } from './repository/data-space.ts';
import { calculateFileHash } from './backup-common.ts';
import { shouldPurgeOnStart } from './startup-cleanup.ts';
import { rustTrim } from '../util/portable.ts';

const LOG_TARGET = 'dstu_storage::data_space';

export interface SlotIntegrityReport {
  slot: string; dir_path: string; exists: boolean; has_data: boolean; has_database: boolean;
  database_files: string[]; subdirectories: string[]; total_size_bytes: number; file_count: number; issues: string[];
}
export function isTestSlot(slot: SlotName): boolean { return slot === 'slotC' || slot === 'slotD'; }
export function isHealthy(report: Pick<SlotIntegrityReport, 'issues'>): boolean { return report.issues.length === 0; }
export function integritySummary(report: SlotIntegrityReport): string {
  return isHealthy(report) ? `插槽 ${report.slot} 完整: ${report.database_files.length} 个数据库文件, ${report.subdirectories.length} 个子目录, ${(report.total_size_bytes / 1024 / 1024).toFixed(2)} MB`
    : `插槽 ${report.slot} 异常: ${report.issues.join('; ')}`;
}
export function calculateDirSize(dir: string): number {
  if (!isDirectory(dir)) return 0;
  let total = 0;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name), meta = fs.lstatSync(file);
    if (meta.isDirectory()) total += calculateDirSize(file); else if (meta.isFile()) total += meta.size;
  }
  return total;
}
export class DataSpaceManager extends DataSpace {
  readonly publication: Pick<CryptoPublication, 'recover'>;
  constructor(baseDir: string, publication: Pick<CryptoPublication, 'recover'>) { super(baseDir); this.publication = publication; }
  get legacyPendingPath(): string { return path.join(this.slotsDir, '.legacy_migration_pending'); }
  get legacyCompletePath(): string { return path.join(this.slotsDir, '.legacy_migration_complete'); }
  get recoveryBackupsDir(): string { return path.join(this.baseDir, 'recovery/backups'); }
  ensureLayout(): void {
    assertDataSpaceRoot(this.baseDir);
    for (const slot of ['slotA', 'slotB', 'slotC', 'slotD'] as const) fs.mkdirSync(this.slotDir(slot), { recursive: true });
    if (!fs.existsSync(this.statePath)) this.readState();
    if (!fs.existsSync(this.legacyCompletePath)) {
      const retry = fs.existsSync(this.legacyPendingPath);
      const entries = legacyRootEntryNames(this.baseDir);
      const slotA = this.slotDir('slotA');
      // Unknown files alone are not evidence of a pre-slot installation. In particular
      // don't sweep a directory supplied by a path override into a new slot.
      const migrate = retry || existingCoreFiles(this.baseDir).length > 0;
      const data = migrate ? entries : entries.filter(name => name === 'backups');
      if (data.length && (dirHasData(this.slotDir('slotB')) || (migrate && !retry && existingCoreFiles(slotA).length))) {
        throw new Error('旧版根目录和数据槽均有数据，为避免合并不同时间线，已停止迁移，请先备份并确认');
      }
      if (data.length || retry) {
        if (!retry) atomicWriteBytes(this.legacyPendingPath, '1');
        for (const name of data) {
          const source = path.join(this.baseDir, name), destination = path.join(slotA, name);
          if (!retry && fs.existsSync(destination)) throw new Error('旧版部分迁移存在源/目标冲突，拒绝覆盖可能已更新的数据');
          movePathPreserving(source, destination);
        }
        const errors: string[] = [];
        this.copyLegacySecurityEntries(retry, errors);
        if (errors.length) throw new Error(`数据迁移失败 (${errors.length} 个错误): ${errors.join('; ')}`);
      }
      atomicWriteBytes(this.legacyCompletePath, '1');
      removeFileIfExists(this.legacyPendingPath);
    }
    this.migrateLegacySlotBackups();
  }
  /**
   * RUST-FIX(RF-W07-legacy-root-security-entries-copy): Rust 把根目录的 `.master_key`、`.secure` 当数据整体搬进 slotA，
   * 根目录的云凭据 SecureStore（`get_secure_store`）随之丢了种子。TS 把两者留在根目录（llm 主密钥、云凭据读根目录），
   * 另给 slotA 一份副本（主库 SecureStore 读 `db_path.parent()`；回退旧版时 LLMManager 读槽内主密钥）。
   */
  private copyLegacySecurityEntries(retry: boolean, errors: string[]): void {
    const slotA = this.slotDir('slotA');
    for (const [name, evidence] of [['.master_key', '.master_key'], ['.secure', path.join('.secure', '.key_seed')]] as const) {
      if (!fs.lstatSync(path.join(this.baseDir, evidence), { throwIfNoEntry: false })?.isFile()) continue;
      const source = path.join(this.baseDir, name), destination = path.join(slotA, name);
      try {
        if (fs.lstatSync(destination, { throwIfNoEntry: false })) {
          if (!retry || pathsEqual(source, destination)) continue;
          // A pending marker cannot distinguish a partial copy from an independent key.
          const archive = fs.mkdtempSync(path.join(this.slotsDir, '.legacy-security-'));
          movePathPreserving(destination, path.join(archive, name));
        }
        copyPathDurable(source, destination);
        if (process.platform !== 'win32') fs.chmodSync(destination, fs.statSync(source).mode & 0o777);
      } catch (error) { errors.push(`[DataSpace] 复制安全文件失败 ${JSON.stringify(source)} -> ${JSON.stringify(destination)}: ${errorText(error)}`); }
    }
  }
  migrateLegacySlotBackups(): void {
    const recovery = path.join(this.baseDir, 'recovery'), root = this.recoveryBackupsDir;
    fs.mkdirSync(root, { recursive: true }); syncDirectory(recovery);
    const journalPath = path.join(recovery, '.slot_backup_migration.json');
    const journal = new Set(fs.existsSync(journalPath) ? readJson<string[]>(journalPath, '槽内备份迁移日志') : []);
    for (const slot of ['slotA', 'slotB'] as const) {
      const sourceRoot = path.join(this.slotDir(slot), 'backups'); if (!isDirectory(sourceRoot)) continue;
      for (const name of fs.readdirSync(sourceRoot)) {
        const source = path.join(sourceRoot, name), destination = path.join(root, name), key = `${slot}/${name}`;
        if (fs.existsSync(destination)) {
          if (!pathsEqual(source, destination)) throw new Error(`槽内备份迁移发现同名异内容产物，拒绝覆盖: ${source} -> ${destination}`);
        } else {
          const temporary = path.join(root, `.migrating-${slot}-${randomUUID()}`);
          copyPathDurable(source, temporary);
          if (!pathsEqual(source, temporary)) { removePath(temporary); throw new Error(`槽内备份复制校验失败: ${source}`); }
          renameSyncWithRetry(temporary, destination); syncDirectory(root);
        }
        if (!journal.has(key)) { journal.add(key); atomicWriteJson(journalPath, [...journal].sort()); syncDirectory(recovery); }
        removePath(source); syncDirectory(sourceRoot);
      }
      if (fs.readdirSync(sourceRoot).length === 0) { fs.rmdirSync(sourceRoot); syncDirectory(this.slotDir(slot)); }
    }
  }
  async initializeOnStart(): Promise<void> {
    this.ensureLayout(); const state = this.readState();
    const lease = state.restore_cutover_pending;
    const current = state.active === 'slotB' ? 'slotB' : 'slotA';
    const pending = state.pending ? slotFromName(state.pending) : undefined;
    const switching = pending !== undefined && !isTestSlot(pending) && dirHasData(this.slotDir(pending));
    const active = switching ? pending : current;
    // Validate before consuming pending. A temporarily missing target must be retryable
    // with the original active slot, lease and previous contents still intact.
    if (lease && (lease.target_slot !== active || !dirHasData(this.slotDir(active)))) {
      throw new Error(`恢复维护租约目标 ${lease.target_slot} 未激活（当前 ${state.active}），拒绝在不确定数据槽上启动`);
    }
    if (!shouldPurgeOnStart(this.baseDir)) {
      if (switching && !existingCoreFiles(this.slotDir(active)).length && existingCoreFiles(this.slotDir(current)).length) {
        throw new Error(`目标数据槽 ${active} 未找到核心数据库，请检查数据目录后重启`);
      }
      if (lease) this.checkRestoreSelection(active, current, lease, switching);
      // A verified restore must match the original snapshot until pending is consumed.
      const activation = switching && lease?.core_sha256 ? 'readonly' : 'activate';
      this.checkCoreFiles(active, switching || lease ? activation : 'presence');
    }
    if (state.pending !== null) {
      state.active = active;
      state.pending = null;
      this.writeState(state);
    }
    await this.publication.recover(this.baseDir, lease ? [lease.backup_id, lease.target_slot] : null);
    // Finalizers run after migrations. Retain the previous slot until activation has completed.
    if (!lease) this.cleanupRestoreTrash(active);
  }
  private checkRestoreSelection(slot: SlotName, previous: SlotName, lease: RestoreCutoverLease, switching: boolean): void {
    const dir = this.slotDir(slot);
    const files = new Set(existingCoreFiles(dir));
    const hashes = lease.core_sha256;
    // Older leases have no hashes. At least prevent losing a database present in the prior slot.
    const prior = hashes ? null : new Set(existingCoreFiles(this.slotDir(previous)));
    for (const name of CORE_DATABASES) {
      const file = coreDatabasePath(dir, name);
      if (prior && !prior.has(coreDatabasePath(this.slotDir(previous), name))) continue;
      if (!files.has(file) || !fs.lstatSync(file).isFile()) {
        throw new Error(`恢复槽缺少核心数据库 ${name}，请保留原文件并检查数据目录后重试`);
      }
      // Once pending is consumed, normal startup migrations can change bytes before
      // the activation acknowledgement. Retrying cleanup must not demand the old hash.
      if (!switching || !hashes) continue;
      for (const suffix of ['-wal', '-journal']) {
        const sidecar = fs.lstatSync(file + suffix, { throwIfNoEntry: false });
        if (sidecar && (!sidecar.isFile() || sidecar.size > 0)) {
          throw new Error(`恢复槽核心数据库 ${name} 存在未验证的日志，请保留原文件并检查数据目录后重试`);
        }
      }
      if (calculateFileHash(file) !== hashes[name]) {
        throw new Error(`恢复槽核心数据库 ${name} 与已验证的备份不一致，请保留原文件并检查数据目录后重试`);
      }
    }
  }
  private checkCoreFiles(slot: SlotName, policy: DatabaseCheck): void {
    for (const file of existingCoreFiles(this.slotDir(slot))) {
      if (!checkSqliteDatabase(file, policy)) {
        throw new Error(`数据槽 ${slot} 的核心数据库 ${path.basename(file)} 为空或未通过检查，请保留原文件并检查数据目录后重试`);
      }
    }
  }
  inactiveSlot(): SlotName { return this.activeSlot() === 'slotA' ? 'slotB' : 'slotA'; }
  inactiveDir(): string { return this.slotDir(this.inactiveSlot()); }
  slotSize(slot: SlotName): number { return calculateDirSize(this.slotDir(slot)); }
  verifySlotIntegrity(slot: SlotName): SlotIntegrityReport {
    const dir = this.slotDir(slot);
    const r: SlotIntegrityReport = { slot, dir_path: dir, exists: false, has_data: false, has_database: false, database_files: [], subdirectories: [], total_size_bytes: 0, file_count: 0, issues: [] };
    if (!isDirectory(dir)) { r.issues.push('插槽目录不存在'); return r; }
    r.exists = true; r.has_data = dirHasData(dir);
    if (!r.has_data) { r.issues.push('插槽目录为空'); return r; }
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { names = []; }
    for (const name of names) {
      const file = path.join(dir, name);
      if (isDirectory(file)) r.subdirectories.push(name);
      else if (isFile(file)) {
        r.file_count++;
        try { r.total_size_bytes += fs.lstatSync(file).size; }
        catch (error) { storageLog(LOG_TARGET, 'warn', `[DataSpace] 读取插槽条目大小失败 ${file}: ${errorText(error)}`); }
        if (/\.(db|sqlite|sqlite3)$/.test(name.toLowerCase())) r.database_files.push(name);
      }
    }
    for (const name of r.subdirectories) {
      try { r.total_size_bytes += calculateDirSize(path.join(dir, name)); }
      catch (error) { storageLog(LOG_TARGET, 'warn', `[DataSpace] 计算子目录大小失败 ${path.join(dir, name)}: ${errorText(error)}`); }
    }
    r.has_database = r.database_files.length > 0;
    if (!r.has_database) r.issues.push('未找到数据库文件 (*.db / *.sqlite / *.sqlite3)');
    return r;
  }
  cleanupRestoreTrash(target: SlotName): number {
    if (isTestSlot(target)) return 0;
    let removed = 0;
    for (const name of fs.readdirSync(this.slotsDir)) if (name.startsWith(`${target}.trash-`)) { removePath(path.join(this.slotsDir, name)); removed++; }
    return removed;
  }
  clearSlotForRestore(target: SlotName): string | null {
    if (!isTestSlot(target)) {
      const state = this.readState();
      if (target === (state.active === 'slotB' ? 'slotB' : 'slotA')) throw new Error(`拒绝清空活跃插槽 ${target}：恢复必须写入非活跃插槽`);
      if (state.pending === target || state.restore_cutover_pending) {
        throw new Error('已有待激活的恢复或数据槽切换，请先重启应用，当前恢复点已保留');
      }
    }
    const dir = this.slotDir(target);
    if (!dirHasData(dir)) { fs.mkdirSync(dir, { recursive: true }); return null; }
    const trash = path.join(this.slotsDir, `${target}.trash-${timestampCompact()}-${randomUUID()}`);
    // A locked or busy slot can hold the last recoverable copy. Never empty it piecemeal.
    try { renameSyncWithRetry(dir, trash); }
    catch (error) { throw new Error(`无法保留旧数据槽 ${target}，已中止恢复: ${errorText(error)}`); }
    fs.mkdirSync(dir, { recursive: true });
    return trash;
  }
  markPendingSwitch(target: SlotName): void {
    const dir = this.slotDir(target);
    if (!isDirectory(dir)) throw new Error(`目标插槽目录不存在: ${dir}，无法切换`);
    if (!dirHasData(dir)) throw new Error(`目标插槽 ${target} 目录为空，没有可用数据，无法切换`);
    const state = this.readState();
    if (state.restore_cutover_pending) throw new Error('已有待激活的恢复，请先重启应用');
    this.checkCoreFiles(target, { previewDir: path.join(this.baseDir, 'recovery') });
    state.pending = target; this.writeState(state);
  }
  markRestoreCutoverPending(target: SlotName, backupId: string, coreHashes?: Readonly<Record<string, string>>): void {
    if (!dirHasData(this.slotDir(target))) throw new Error(`恢复目标插槽 ${target} 不存在或为空`);
    if (!rustTrim(backupId)) throw new Error('恢复维护租约缺少 backup_id');
    const state = this.readState(), lease = state.restore_cutover_pending;
    if (lease && (lease.target_slot !== target || lease.backup_id !== backupId)) throw new Error(`已有恢复维护租约: backup=${lease.backup_id}, target=${lease.target_slot}`);
    if (lease) return;
    this.checkCoreFiles(target, 'presence');
    state.pending = target;
    state.restore_cutover_pending = {
      target_slot: target, backup_id: backupId, created_at: utcNow(), activation_committed: false, core_sha256: coreHashes,
    };
    this.writeState(state);
  }
  restoreCutoverPending(): RestoreCutoverLease | null { return this.readState().restore_cutover_pending ?? null; }
  markRestoreActivationCommitted(activeDir: string, backupId: string): void {
    const state = this.readState(), slot = slotFromName(state.active);
    if (!slot) throw new Error('活动槽名称无效');
    if (this.slotDir(slot) !== activeDir) throw new Error('恢复维护租约的活动槽路径不匹配');
    const lease = state.restore_cutover_pending; if (!lease) throw new Error('恢复维护租约不存在');
    if (lease.target_slot !== state.active || lease.backup_id !== backupId) throw new Error('恢复维护租约与已激活槽不匹配');
    lease.activation_committed = true; this.writeState(state);
  }
  completeRestoreCutover(activeDir: string): boolean {
    const state = this.readState(), lease = state.restore_cutover_pending; if (!lease) return false;
    const slot = slotFromName(state.active); if (!slot) throw new Error('活动槽名称无效');
    if (lease.target_slot !== state.active || this.slotDir(slot) !== activeDir || !lease.activation_committed) throw new Error('恢复槽尚未完成激活、迁移与校验，拒绝解除维护租约');
    delete state.restore_cutover_pending; this.writeState(state); return true;
  }
  clearTestSlots(): void {
    for (const slot of ['slotC', 'slotD'] as const) { const dir = this.slotDir(slot); if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true }); fs.mkdirSync(dir, { recursive: true }); }
  }
}

/** Startup timeline conflict journal, data_space.rs:97-994. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { StartupRecoveryCandidate, StartupRecoveryIncident, StartupRecoveryResolveResponse, StartupRecoveryStatus } from '../../../contracts/ipc/generated/F3-storage.ts';
import { assertDataSpaceRoot, DataSpace, dirHasData, existingCoreFiles, hasNonemptyCoreFiles, isLegacyRootEntry, legacyRootEntryNames } from './locations.ts';
import { shouldPurgeOnStart } from './startup-cleanup.ts';
import { atomicWriteBytes, atomicWriteJson, errorText, isDirectory, isFile, movePathPreserving, pathsEqual, readJson, removeFileIfExists, syncDirectory, timestampCompact, utcNow } from './data-space-files.ts';
import { storageLog } from './logging.ts';
import { checkSqliteDatabase, type DatabaseCheck } from './repository/data-space.ts';
import { rfc3339FromDate } from './time.ts';

const LOG_TARGET = 'dstu_storage::data_space';

interface RecoveryJournal { quarantined: string[]; restored_to_slot_a: string[]; slot_a_archived: boolean }
export function incidentDir(base: string, id: string): string { return path.join(base, 'recovery/incidents', id); }
function manifestPath(base: string, id: string): string { return path.join(incidentDir(base, id), 'manifest.json'); }
function pointerPath(base: string): string { return path.join(base, 'recovery/current-startup-incident.json'); }
function requiresRestart(operation: string): boolean { return ['data_space_init', 'active_data_directory', 'startup_cleanup', 'startup_cleanup_marker'].includes(operation); }
function failureIncident(operation: string, error: unknown): StartupRecoveryIncident {
  return { incident_id: `startup-preflight-${randomUUID()}`, created_at: utcNow(), resolved: false, recovery_error: errorText(error), failed_operation: operation, retry_requires_restart: requiresRestart(operation), candidates: [], legacy_entries: [] };
}
export class StartupRecoveryState {
  readonly baseDir: string;
  private incident: StartupRecoveryIncident | null;
  constructor(baseDir: string, incident: StartupRecoveryIncident | null) { this.baseDir = baseDir; this.incident = incident; }
  static failed(base: string, operation: string, error: unknown): StartupRecoveryState { return new StartupRecoveryState(base, failureIncident(operation, error)); }
  setFailure(operation: string, error: unknown): void { this.incident = failureIncident(operation, error); }
  status(): StartupRecoveryStatus { return { recovery_required: this.incident !== null && !this.incident.resolved, ...(this.incident ? { incident: structuredClone(this.incident) } : {}) }; }
  incidents(): StartupRecoveryIncident[] {
    const root = path.join(this.baseDir, 'recovery/incidents'); if (!isDirectory(root)) return [];
    const results: StartupRecoveryIncident[] = [];
    for (const name of fs.readdirSync(root)) {
      if (!isDirectory(path.join(root, name))) continue;
      const file = manifestPath(this.baseDir, name); if (!isFile(file)) continue;
      try { results.push(readIncident(file)); }
      catch (error) { storageLog(LOG_TARGET, 'warn', `[DataSpace] 跳过无法读取的恢复事件 ${file}: ${errorText(error)}`); }
    }
    return results.sort((a, b) => a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0);
  }
  resolve(candidateId: string): StartupRecoveryResolveResponse {
    if (!this.incident) throw new Error('当前没有待处理的启动恢复事件');
    // A second window or an earlier instance may already have completed this incident.
    const current = readCurrentIncident(this.baseDir);
    if (!current || current.resolved || current.incident_id !== this.incident.incident_id) {
      throw new Error('启动恢复事件已变更，请重新检查');
    }
    if (current.failed_operation === 'quarantine_legacy' || !current.candidates.length) throw new Error('旧版数据尚未隔离完成，请先重新检查');
    this.incident = current;
    let response: StartupRecoveryResolveResponse;
    try { response = resolveIncident(this.baseDir, this.incident, candidateId); }
    catch (error) { recordError(this.baseDir, this.incident, 'resolve_selection', error); throw error; }
    this.incident = null; return response;
  }
  retryPreflight(): StartupRecoveryStatus {
    if (this.incident?.failed_operation && requiresRestart(this.incident.failed_operation)) return this.status();
    try { this.incident = prepareStartupRecovery(this.baseDir); }
    catch (error) { this.incident = failureIncident('startup_preflight', error); }
    return this.status();
  }
  incidentDirectory(id: string): string {
    if (!id || id.includes('/') || id.includes('\\') || id === '.' || id === '..') throw new Error('恢复事件 id 无效');
    const root = path.join(this.baseDir, 'recovery/incidents'), candidate = path.join(root, id);
    if (!isDirectory(candidate)) throw new Error('恢复事件目录不存在');
    const canonicalRoot = fs.realpathSync(root), canonical = fs.realpathSync(candidate), relative = path.relative(canonicalRoot, canonical);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('恢复事件目录越界');
    return canonical;
  }
}
function readIncident(file: string): StartupRecoveryIncident {
  const value = readJson<StartupRecoveryIncident>(file, '启动恢复事件清单');
  if (typeof value.incident_id !== 'string' || typeof value.created_at !== 'string' || typeof value.resolved !== 'boolean' || !Array.isArray(value.candidates)) throw new Error('解析启动恢复事件清单失败: 缺少必填字段');
  value.retry_requires_restart ??= false; value.legacy_entries ??= [];
  if (!Array.isArray(value.legacy_entries) || value.legacy_entries.some(name =>
    typeof name !== 'string' || !name || name === '.' || name === '..' || path.basename(name) !== name || !isLegacyRootEntry(name))) {
    throw new Error('启动恢复清单含无效的旧版数据条目，已停止移动文件');
  }
  for (const c of value.candidates) { c.core_database_filenames ??= []; c.valid_core_database_filenames ??= []; c.selectable ??= false; }
  return value;
}
function readCurrentIncident(base: string): StartupRecoveryIncident | null {
  const pointer = pointerPath(base);
  if (!fs.existsSync(pointer)) return null;
  const { incident_id: id } = readJson<{ incident_id: string }>(pointer, '启动恢复 current pointer');
  if (typeof id !== 'string' || !id || id === '.' || id === '..' || id.includes('/') || id.includes('\\')) {
    throw new Error('启动恢复 current pointer 的事件 id 无效');
  }
  const incident = readIncident(manifestPath(base, id));
  if (incident.incident_id !== id) throw new Error('启动恢复 current pointer 与事件清单不匹配');
  return incident;
}
function readJournal(file: string): RecoveryJournal {
  if (fs.existsSync(file)) {
    const j = readJson<Partial<RecoveryJournal>>(file, '启动恢复操作日志');
    return { quarantined: j.quarantined ?? [], restored_to_slot_a: j.restored_to_slot_a ?? [], slot_a_archived: j.slot_a_archived ?? false };
  }
  const j = { quarantined: [], restored_to_slot_a: [], slot_a_archived: false }; atomicWriteJson(file, j); return j;
}
function recordError(base: string, incident: StartupRecoveryIncident, operation: string, error: unknown): void {
  if (operation === 'quarantine_legacy') incident.candidates = [];
  incident.recovery_error = errorText(error); incident.failed_operation = operation; incident.retry_requires_restart = requiresRestart(operation);
  const file = manifestPath(base, incident.incident_id);
  if (isDirectory(path.dirname(file))) {
    try { atomicWriteJson(file, incident); }
    catch (writeError) { storageLog(LOG_TARGET, 'warn', `[DataSpace] 无法持久化恢复错误 ${file}: ${errorText(writeError)}`); }
  }
}
export function prepareStartupRecovery(base: string): StartupRecoveryIncident | null {
  assertDataSpaceRoot(base);
  const pointer = pointerPath(base), recovery = path.join(base, 'recovery');
  const current = readCurrentIncident(base);
  if (current) {
    if (current.resolved) { removeFileIfExists(pointer); syncDirectory(recovery); return null; }
    try { quarantineLegacyEntries(base, current); } catch (error) { recordError(base, current, 'quarantine_legacy', error); return current; }
    if (current.selected_candidate != null) {
      try { resolveIncident(base, current, current.selected_candidate); return null; } catch (error) { recordError(base, current, 'resume_selection', error); }
    }
    return current;
  }
  const space = new DataSpace(base), slotA = space.slotDir('slotA');
  const state = space.persistedState();
  const entries = fs.existsSync(path.join(space.slotsDir, '.legacy_migration_complete')) ? [] : legacyRootEntryNames(base);
  const retry = fs.existsSync(path.join(space.slotsDir, '.legacy_migration_pending'));
  const conflict = entries.some(name => {
    const target = path.join(slotA, name);
    return fs.existsSync(target) && (!retry || !pathsEqual(path.join(base, name), target));
  });
  // A pending marker only establishes that migration started. A different destination
  // may contain later edits, while byte-identical copies can safely be resumed.
  const separateTimeline = entries.length > 0 && existingCoreFiles(base).length > 0
    && (state?.active === 'slotB' || (!retry && existingCoreFiles(slotA).length > 0));
  const legacyConflict = separateTimeline || conflict || (entries.length > 0 && dirHasData(space.slotDir('slotB')));
  if (!legacyConflict) {
    // Let the user keep the surviving timeline if the current or manually requested
    // database disappeared. Restore leases and explicit purges have their own protocol.
    if (entries.length || !state || state.restore_cutover_pending || shouldPurgeOnStart(base)) return null;
    const requested = state.pending === 'slotA' || state.pending === 'slotB' ? state.pending : state.active;
    const target = requested === 'slotB' ? 'slotB' : 'slotA';
    if (hasNonemptyCoreFiles(space.slotDir(target))
      || !hasNonemptyCoreFiles(space.slotDir(target === 'slotA' ? 'slotB' : 'slotA'))) return null;
  }
  if (state?.restore_cutover_pending) throw new Error('恢复维护租约仍在，无法合并旧版数据，请先备份并核对数据目录');
  const incidents = path.join(recovery, 'incidents'); fs.mkdirSync(incidents, { recursive: true }); syncDirectory(recovery);
  const compact = timestampCompact(); const id = `${compact.slice(0, 8)}T${compact.slice(8)}Z-${randomUUID()}`;
  const directory = incidentDir(base, id); fs.mkdirSync(directory); fs.mkdirSync(path.join(directory, 'legacy-root')); syncDirectory(incidents);
  const incident: StartupRecoveryIncident = { incident_id: id, created_at: utcNow(), resolved: false, retry_requires_restart: false, candidates: [], legacy_entries: entries };
  atomicWriteJson(manifestPath(base, id), incident); atomicWriteJson(path.join(directory, 'journal.json'), { quarantined: [], restored_to_slot_a: [], slot_a_archived: false });
  atomicWriteJson(pointer, { incident_id: id });
  try { quarantineLegacyEntries(base, incident); } catch (error) { recordError(base, incident, 'quarantine_legacy', error); }
  return incident;
}
function quarantineLegacyEntries(base: string, incident: StartupRecoveryIncident): void {
  const directory = incidentDir(base, incident.incident_id), legacy = path.join(directory, 'legacy-root'); fs.mkdirSync(legacy, { recursive: true });
  const file = path.join(directory, 'journal.json'), j = readJournal(file);
  for (const name of incident.legacy_entries) {
    if (j.quarantined.includes(name)) continue;
    movePathPreserving(path.join(base, name), path.join(legacy, name)); j.quarantined.push(name); j.quarantined.sort(); atomicWriteJson(file, j);
  }
  // When resuming a choice the SQLite file and its WAL may still be in different directories.
  if (incident.selected_candidate == null) incident.candidates = inspectStartupCandidates(base, incident.incident_id);
  if (incident.failed_operation === 'quarantine_legacy') {
    delete incident.failed_operation;
    delete incident.recovery_error;
  }
  atomicWriteJson(manifestPath(base, incident.incident_id), incident);
}
function inspectStartupCandidates(base: string, id: string): StartupRecoveryCandidate[] {
  const preview = { previewDir: path.join(base, 'recovery') };
  const candidates = [
    inspectCandidate('legacy', path.join(incidentDir(base, id), 'legacy-root'), preview),
    inspectCandidate('slotA', path.join(base, 'slots/slotA'), preview),
    inspectCandidate('slotB', path.join(base, 'slots/slotB'), preview),
  ];
  const active = new DataSpace(base).persistedState()?.active;
  let recommended = candidates.find(c => c.id === active && c.selectable);
  let reason = 'state.json 中记录的活动插槽有效';
  if (!recommended) { const valid = candidates.filter(c => c.selectable); if (valid.length === 1) { recommended = valid[0]; reason = '仅此候选检测到受支持的核心数据库'; } }
  for (const c of candidates) {
    c.recommended = recommended?.id === c.id;
    c.recommendation_reason = recommended ? c.recommended ? reason : `推荐候选为 ${recommended.id}` : '候选时间线存在歧义，需要人工选择';
  }
  return candidates;
}
function inspectCandidate(id: string, root: string, policy: DatabaseCheck): StartupRecoveryCandidate {
  let size = 0, latest: number | null = null; const databases: string[] = [];
  function walk(dir: string) {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name), meta = fs.lstatSync(file); if (meta.isSymbolicLink()) continue;
      latest = latest === null ? meta.mtimeMs : Math.max(latest, meta.mtimeMs);
      if (meta.isDirectory()) walk(file); else if (meta.isFile()) { size += meta.size; if (/\.(db|sqlite|sqlite3)$/.test(name.toLowerCase())) databases.push(path.relative(root, file)); }
    }
  }
  if (isDirectory(root)) walk(root); databases.sort();
  const core = existingCoreFiles(root).map(file => path.relative(root, file)).sort();
  // Old layouts may predate some core databases. Every one that is present must be usable.
  const valid = core.filter(name => checkSqliteDatabase(path.join(root, name), policy));
  const selectable = valid.length > 0 && valid.length === core.length;
  return { id, exists: fs.existsSync(root), has_data: dirHasData(root), has_database: databases.length > 0, size_bytes: size,
    latest_modified: latest === null ? null : rfc3339FromDate(new Date(latest)), database_filenames: databases,
    core_database_filenames: core, valid_core_database_filenames: valid, selectable,
    ...(!selectable ? { selection_block_reason: core.length ? '核心数据库为空或未通过完整性检查' : '未检测到 Deep Student 核心数据库' } : {}), recommended: false, recommendation_reason: '' };
}
function finishLegacyMigration(base: string): void {
  const slots = path.join(base, 'slots'); fs.mkdirSync(slots, { recursive: true }); atomicWriteBytes(path.join(slots, '.legacy_migration_complete'), '1');
  removeFileIfExists(path.join(slots, '.legacy_migration_pending')); syncDirectory(slots);
}
function resolveIncident(base: string, incident: StartupRecoveryIncident, candidateId: string): StartupRecoveryResolveResponse {
  const space = new DataSpace(base);
  if (space.persistedState()?.restore_cutover_pending) throw new Error('恢复维护租约仍在，不能改选数据槽');
  if (incident.resolved) throw new Error('启动恢复事件已经解决');
  if (!['legacy', 'slotA', 'slotB'].includes(candidateId)) throw new Error('候选 id 必须是 legacy、slotA 或 slotB');
  if (incident.selected_candidate != null && incident.selected_candidate !== candidateId) throw new Error(`恢复事件已开始选择 ${incident.selected_candidate}，不能改选 ${candidateId}`);
  delete incident.recovery_error; delete incident.failed_operation; incident.retry_requires_restart = false;
  if (incident.selected_candidate == null) {
    incident.candidates = inspectStartupCandidates(base, incident.incident_id);
    const selected = incident.candidates.find(c => c.id === candidateId);
    if (!selected?.selectable) throw new Error(`无法激活 ${candidateId}：${selected?.selection_block_reason ?? '恢复候选不存在'}`);
    incident.selected_candidate = candidateId; atomicWriteJson(manifestPath(base, incident.incident_id), incident);
  }
  fs.mkdirSync(space.slotsDir, { recursive: true });
  if (candidateId === 'legacy') {
    const directory = incidentDir(base, incident.incident_id), file = path.join(directory, 'journal.json'), j = readJournal(file), slotA = space.slotDir('slotA');
    if (!j.slot_a_archived) {
      if (fs.existsSync(slotA)) movePathPreserving(slotA, path.join(directory, 'slotA-before-legacy'));
      j.slot_a_archived = true; atomicWriteJson(file, j);
    }
    fs.mkdirSync(slotA, { recursive: true }); syncDirectory(space.slotsDir);
    for (const name of incident.legacy_entries) {
      if (j.restored_to_slot_a.includes(name)) continue;
      movePathPreserving(path.join(directory, 'legacy-root', name), path.join(slotA, name));
      j.restored_to_slot_a.push(name); j.restored_to_slot_a.sort(); atomicWriteJson(file, j);
    }
  }
  // The choice is durable and every legacy sidecar has reached its destination.
  const active = candidateId === 'slotB' ? 'slotB' : 'slotA';
  if (!inspectCandidate(active, space.slotDir(active), 'activate').selectable) {
    throw new Error(`无法激活 ${active}：核心数据库未通过检查，请检查后重试`);
  }
  space.writeState({ active, pending: null }); finishLegacyMigration(base);
  atomicWriteJson(manifestPath(base, incident.incident_id), { ...incident, resolved: true, resolved_at: utcNow() });
  // The persisted resolution is authoritative. A leftover pointer is removed on next preflight.
  try { removeFileIfExists(pointerPath(base)); syncDirectory(path.join(base, 'recovery')); }
  catch (error) { storageLog(LOG_TARGET, 'warn', `清理已解决的启动恢复指针失败: ${errorText(error)}`); }
  return { resolved: true, restart_required: true, selected_candidate: candidateId, incident_id: incident.incident_id };
}

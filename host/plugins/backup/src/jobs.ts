import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { CommandError } from '../../../kernel/api.ts';
import type {
  BackupJobContext, BackupJobManager, BackupJobParams, BackupJobEvent,
  BackupJobKind, BackupJobPhase, BackupJobStatus, BackupJobResultPayload,
  BackupJobSummary, JobCheckpoint, PersistedJob, ImportProgress,
} from '../api.ts';
import { ioMessage, utcNow } from './io.ts';
import { assertPrivateBackupRoot, backupDir, validateBackupId } from './paths.ts';
import {
  backupPhaseStageCode, formatBackupProgressMessage, inferBackupProgressMessageKey, resolveBackupLocale,
} from './progress-messages.ts';

export const INCREMENTAL_BACKUP_DISABLED_MESSAGE = 'Incremental backup has been removed; use full backup or cloud sync';
export function defaultJobParams(): BackupJobParams {
  return { backup_type: 'full', include_assets: false, compression_level: 6, include_checksums: true };
}
const terminal = (status: BackupJobStatus) => status === 'completed' || status === 'failed' || status === 'cancelled';
export function canTransitionTo(from: BackupJobStatus, to: BackupJobStatus): boolean {
  if (from === to) return !terminal(from);
  return from === 'queued' ? ['running', 'failed', 'cancelled'].includes(to)
    : from === 'running' && terminal(to);
}

interface JobState {
  event: BackupJobEvent;
  cancelled: boolean;
  startedInstant?: number;
  maxDuration: number | null;
  params?: BackupJobParams;
  checkpoint?: JobCheckpoint;
}

// PersistedJob and nested structs accept serde aliases but discard unknown fields.
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected struct');
  return value as Record<string, unknown>;
}
function field(value: Record<string, unknown>, name: string): unknown {
  const alias = name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
  if (alias !== name && name in value && alias in value) throw new Error(`duplicate field \`${name}\``);
  return name in value ? value[name] : value[alias];
}
function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('expected string');
  return value;
}
function uint(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new Error('expected unsigned integer');
  return value;
}
function date(value: unknown): string {
  const input = text(value);
  if (!Number.isFinite(Date.parse(input))) throw new Error('invalid date');
  return input;
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('expected sequence');
  return value.map(text);
}
function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('expected boolean');
  return value;
}
export function parseJobParams(value: unknown): BackupJobParams {
  const obj = record(value);
  const result: BackupJobParams = {
    include_assets: field(obj, 'include_assets') === undefined ? false : boolean(field(obj, 'include_assets')),
    include_checksums: field(obj, 'include_checksums') === undefined ? false : boolean(field(obj, 'include_checksums')),
  };
  for (const name of ['backup_type', 'base_version', 'zip_path', 'zip_revision', 'backup_id', 'output_path'] as const) {
    const v = field(obj, name);
    if (v != null) result[name] = text(v);
  }
  const assets = field(obj, 'asset_types');
  const transfer = field(obj, 'cloud_transfer');
  if (transfer != null) result.cloud_transfer = boolean(transfer);
  if (assets != null) result.asset_types = strings(assets);
  const level = field(obj, 'compression_level');
  if (level != null) {
    result.compression_level = uint(level);
    if (result.compression_level > 4294967295) throw new Error('expected u32');
  }
  return result;
}

// A ZIP export cannot be replayed by the ordinary backup worker. Its password
// and the user's file selection are deliberately not recoverable from disk.
export function isZipExportCheckpoint(job: Pick<PersistedJob, 'kind' | 'params'>): boolean {
  if (job.kind !== 'export' || !job.params || typeof job.params !== 'object') return false;
  const params = job.params as Record<string, unknown>;
  return (params.output_path ?? params.outputPath ?? params.zip_path ?? params.zipPath) != null;
}

function parseCheckpoint(value: unknown): JobCheckpoint {
  const obj = record(value);
  const checkpoint: JobCheckpoint = {
    processed_items: strings(field(obj, 'processed_items')),
    last_updated: date(field(obj, 'last_updated')),
    current_index: uint(field(obj, 'current_index')),
    total_items: uint(field(obj, 'total_items')),
  };
  const partial = field(obj, 'partial_output');
  if (partial != null) checkpoint.partial_output = text(partial);
  return checkpoint;
}
function parsePersistedJob(value: unknown): PersistedJob {
  const obj = record(value);
  const kind = text(obj.kind);
  const status = text(obj.status);
  const phase = text(obj.phase);
  if (!['export', 'import'].includes(kind) || !['queued', 'running', 'completed', 'failed', 'cancelled'].includes(status)
    || !['queued', 'scan', 'checkpoint', 'compress', 'verify', 'extract', 'replace', 'cleanup', 'completed', 'failed', 'cancelled'].includes(phase)) throw new Error('unknown variant');
  if (typeof obj.progress !== 'number' || !Number.isFinite(obj.progress)) throw new Error('expected f32');
  const result: PersistedJob = {
    job_id: text(field(obj, 'job_id')), kind: kind as BackupJobKind, status: status as BackupJobStatus,
    phase: phase as BackupJobPhase, progress: Math.fround(obj.progress), created_at: date(field(obj, 'created_at')),
    params: obj.params ?? null,
  };
  if (field(obj, 'started_at') != null) result.started_at = date(field(obj, 'started_at'));
  if (obj.checkpoint != null) result.checkpoint = parseCheckpoint(obj.checkpoint);
  if (field(obj, 'error_message') != null) result.error_message = text(field(obj, 'error_message'));
  return result;
}

export class Jobs implements BackupJobManager {
  readonly _ctx: Context;
  readonly _states = new Map<string, JobState>();
  readonly _timers = new Set<ReturnType<typeof setTimeout>>();
  readonly _persistDir: string;
  _disposed = false;
  constructor(ctx: Context) {
    this._ctx = ctx;
    this._persistDir = join(ctx.app.dataDir, 'backup_jobs');
    // 卸载即取消在途作业：执行方在下一个检查点走取消路径清理半成品；此后不再发事件、不再起计时器。
    ctx.effect(() => () => {
      this._disposed = true;
      for (const timer of this._timers) clearTimeout(timer);
      this._timers.clear();
      for (const state of this._states.values()) {
        if (state.event.cancellable && !terminal(state.event.status)) state.cancelled = true;
      }
    });
  }
  createJob(kind: BackupJobKind): BackupJobContext { return this.createJobWithId(randomUUID(), kind); }
  createJobWithId(id: string, kind: BackupJobKind): BackupJobContext {
    const state: JobState = { event: { job_id: id, kind, status: 'queued', phase: 'queued', progress: 0,
      message: null, processed_items: 0, total_items: 0, eta_seconds: null, cancellable: true, created_at: utcNow() },
    cancelled: false, maxDuration: 4 * 60 * 60 * 1000 };
    this._states.set(id, state);
    this._emit(id);
    return new JobContext(this, state);
  }
  requestCancel(id: string): boolean {
    const state = this._states.get(id);
    if (!state || state.cancelled || !state.event.cancellable || terminal(state.event.status)) return false;
    state.cancelled = true;
    // The worker may still be writing an entry when the process exits. A user
    // cancellation must not look like an interrupted import on the next start.
    if (state.checkpoint && state.params?.zip_path) this._persistQuietly(id);
    return true;
  }
  /** Publication cannot be undone by a cancellation request once the cutover starts. */
  beginCommit(id: string): boolean {
    const state = this._states.get(id);
    if (!state || state.cancelled || terminal(state.event.status)) return false;
    state.event.phase = 'replace';
    state.event.cancellable = false;
    this._emit(id);
    return true;
  }
  getJob(id: string): BackupJobSummary | null {
    const state = this._states.get(id);
    if (!state) return null;
    const e = state.event;
    return structuredClone({ job_id: id, kind: e.kind, status: e.status, phase: e.phase,
      progress: Math.min(100, Math.max(0, e.progress)), message: e.message, created_at: e.created_at,
      ...(e.started_at === undefined ? {} : { started_at: e.started_at }),
      ...(e.finished_at === undefined ? {} : { finished_at: e.finished_at }),
      ...(e.result === undefined ? {} : { result: e.result }),
      resumable: e.status === 'failed' && e.result?.resumable_job_id === id });
  }
  listJobs(): BackupJobSummary[] { return [...this._states.keys()].map(id => this.getJob(id)!); }
  _update(id: string, status: BackupJobStatus, phase: BackupJobPhase, progress: number, message: string | null,
    processed: number, total: number, result?: BackupJobResultPayload): void {
    const state = this._states.get(id);
    if (!state) {
      this._ctx.logger('backup').warn(`[BackupJob] 尝试更新不存在的任务状态，job_id=${id}`);
      return;
    }
    if (!canTransitionTo(state.event.status, status)) {
      this._ctx.logger('backup').warn(
        `[BackupJob] 无效的状态转换: ${state.event.status} -> ${status}, job_id=${id}`,
      );
      return;
    }
    Object.assign(state.event, { status, phase, progress: Math.fround(progress), message, processed_items: processed, total_items: total });
    if (result) state.event.result = structuredClone(result);
    if (status === 'running' && state.event.started_at === undefined) {
      state.event.started_at = utcNow(); state.startedInstant = performance.now();
    } else if (terminal(status)) {
      // Only the accepted transition owns the checkpoint. A timeout can be followed by a late cancel.
      state.event.finished_at = utcNow();
      if (status === 'failed') {
        if (!this._persistQuietly(id) && state.event.result) state.event.result.resumable_job_id = null;
      } else {
        this._deleteQuietly(id);
        this.scheduleJobRemoval(id);
      }
    }
    this._emit(id);
  }
  _emit(id: string): void {
    const state = this._states.get(id);
    if (!state || this._disposed) return;
    const event = structuredClone(state.event);
    event.cancellable = event.cancellable && !state.cancelled && !terminal(event.status);
    event.eta_seconds = null;
    if (event.progress > 0 && event.progress < 100 && state.startedInstant !== undefined) {
      const elapsed = Math.fround((performance.now() - state.startedInstant) / 1000);
      if (elapsed > 0) event.eta_seconds = Math.trunc(Math.max(0, Math.fround(elapsed * Math.fround(Math.fround(100 - event.progress) / event.progress))));
    }
    event.progress = Math.min(100, Math.max(0, event.progress));
    const messageKey = inferBackupProgressMessageKey(event.phase, event.message);
    const payload = {
      ...event,
      stage: backupPhaseStageCode(event.phase),
      ...(messageKey ? { message_key: messageKey } : {}),
    };
    this._ctx.backendEvents.emit('backup-job-progress', payload);
  }
  emitLegacyProgress(progress: ImportProgress): void { if (!this._disposed) this._ctx.backendEvents.emit('backup-import-progress', structuredClone(progress)); }
  persistJob(id: string): void {
    if (!existsSync(this._persistDir)) {
      try { mkdirSync(this._persistDir, { recursive: true }); }
      catch (e) { throw new CommandError(`创建持久化目录失败: ${ioMessage(e)}`); }
    }
    const state = this._states.get(id);
    if (!state) throw new CommandError(`任务不存在: ${id}`);
    const e = state.event;
    const cancelling = state.cancelled && !terminal(e.status);
    const persisted: PersistedJob = { job_id: id, kind: e.kind,
      status: cancelling ? 'cancelled' : e.status, phase: cancelling ? 'cancelled' : e.phase,
      progress: e.progress, created_at: e.created_at, params: state.params ?? null,
      ...(e.started_at === undefined ? {} : { started_at: e.started_at }),
      ...(state.checkpoint === undefined ? {} : { checkpoint: state.checkpoint }),
      ...(e.result?.error == null ? {} : { error_message: e.result.error }) };
    const path = join(this._persistDir, `${id}.json`);
    const temp = `${path}.tmp`;
    try { writeFileSync(temp, JSON.stringify(persisted, null, 2)); }
    catch (e) { throw new CommandError(`写入临时文件失败: ${ioMessage(e)}`); }
    try { renameSync(temp, path); }
    catch (e) { throw new CommandError(`重命名文件失败: ${ioMessage(e)}`); }
  }
  loadPersistedJobs(): PersistedJob[] {
    if (!existsSync(this._persistDir)) return [];
    let entries: string[];
    try { entries = readdirSync(this._persistDir); }
    catch (e) { throw new CommandError(`读取持久化目录失败: ${ioMessage(e)}`); }
    const jobs: PersistedJob[] = [];
    for (const name of entries) {
      const path = join(this._persistDir, name);
      try {
        if (extname(path) !== '.json' || !lstatSync(path).isFile()) continue;
        const job = parsePersistedJob(JSON.parse(readFileSync(path, 'utf8')));
        if (name !== `${job.job_id}.json` || validateBackupId(job.job_id) !== job.job_id) continue;
        if (this.interruptedImport(job)) {
          job.phase = 'failed';
          job.status = 'failed';
          job.error_message = formatBackupProgressMessage(resolveBackupLocale(this._ctx), 'zip.import.interrupted');
        }
        jobs.push(job);
      } catch (e) { this._warn(`读取持久化任务失败 ${path}`, e); }
    }
    return jobs;
  }
  private interruptedImport(job: PersistedJob): boolean {
    if (job.kind !== 'import' || job.status !== 'running' || !job.checkpoint || this._states.has(job.job_id)) return false;
    const params = parseJobParams(job.params);
    if (!params.zip_path || !params.backup_id) return false;
    const base = this._ctx.app.dataDir;
    const root = backupDir(base);
    const stage = join(root, '.importing', job.job_id);
    // A published directory must never be re-imported if the process stopped
    // between rename and deleting the checkpoint. Do not adopt arbitrary paths.
    if (job.checkpoint.partial_output !== stage || lstatSync(join(root, validateBackupId(params.backup_id)), { throwIfNoEntry: false })
      || !lstatSync(join(root, '.importing'), { throwIfNoEntry: false })?.isDirectory()
      || !lstatSync(stage, { throwIfNoEntry: false })?.isDirectory()) return false;
    assertPrivateBackupRoot(base);
    const lock = join(base, 'recovery', '.data-governance-operation.lock');
    if (existsSync(lock)) {
      const owner = JSON.parse(readFileSync(lock, 'utf8'));
      if (owner.operation_id === job.job_id) {
        // Same liveness check as acquireProcessOperationLockAt. Signal 0 only probes the PID.
        try { process.kill(owner.process_id, 0); return false; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false; }
      }
    }
    return true;
  }
  deletePersistedJob(id: string): void {
    const path = join(this._persistDir, `${id}.json`);
    if (!existsSync(path)) return;
    try { unlinkSync(path); }
    catch (e) { throw new CommandError(`删除持久化文件失败: ${ioMessage(e)}`); }
  }
  private canRestore(id: string): boolean {
    // While the resumed worker waits for the operation lock, disk still contains the old failure.
    const live = this._states.get(id);
    return !live || live.event.status === 'failed';
  }
  restoreJobFromPersisted(job: PersistedJob): BackupJobContext {
    if (!this.canRestore(job.job_id)) throw new CommandError('该任务已恢复或结束，请勿重复恢复');
    const ctx = this.createJobWithId(job.job_id, job.kind);
    try { ctx.setParams(parseJobParams(job.params)); }
    catch (e) { this._warn('恢复任务参数失败', e); }
    if (job.checkpoint) ctx.restoreCheckpoint(job.checkpoint);
    return ctx;
  }
  listResumableJobs(): PersistedJob[] {
    return this.loadPersistedJobs().filter(job => job.status === 'failed' && job.checkpoint != null
      && this.canRestore(job.job_id) && !isZipExportCheckpoint(job));
  }
  cleanupFinishedPersistedJobs(): number {
    let cleaned = 0;
    for (const job of this.loadPersistedJobs()) {
      if (job.status !== 'completed' && job.status !== 'cancelled') continue;
      try { this.deletePersistedJob(job.job_id); cleaned++; }
      catch (e) { this._warn('清理持久化任务失败', e); }
    }
    return cleaned;
  }
  removeJob(id: string): void { this._states.delete(id); }
  scheduleJobRemoval(id: string): void {
    if (this._disposed) { this.removeJob(id); return; }
    const state = this._states.get(id);
    const timer = setTimeout(() => {
      if (this._states.get(id) === state) this.removeJob(id);
      this._timers.delete(timer);
    }, 60_000);
    timer.unref(); this._timers.add(timer);
  }
  cleanupCompletedJobs(maxAgeSeconds: number): void {
    const now = Date.now();
    for (const [id, state] of [...this._states]) {
      if (terminal(state.event.status)) {
        if (state.event.finished_at && Math.trunc((now - Date.parse(state.event.finished_at)) / 1000) > maxAgeSeconds) this.removeJob(id);
      } else if (state.event.status === 'running' && state.event.cancellable && state.maxDuration !== null && state.startedInstant !== undefined
        && performance.now() - state.startedInstant > state.maxDuration) {
        const locale = resolveBackupLocale(this._ctx);
        this.requestCancel(id);
        this.markFailure(id, formatBackupProgressMessage(locale, 'backup.job_timeout'));
      }
    }
  }
  markFailure(id: string, error: string, stats?: BackupJobResultPayload['stats']): void {
    const state = this._states.get(id);
    const e = state?.event;
    this._update(id, 'failed', 'failed', e?.progress ?? 0, error, e?.processed_items ?? 0, e?.total_items ?? 0,
      { success: false, output_path: null, message: null, error, duration_ms: null, requires_restart: false,
        resumable_job_id: state?.checkpoint && !isZipExportCheckpoint({ kind: state.event.kind, params: state.params }) ? id : null,
        ...(stats === undefined ? {} : { stats }) });
  }
  markCancelled(id: string, message: string | null, stats?: BackupJobResultPayload['stats']): void {
    const locale = resolveBackupLocale(this._ctx);
    this._update(id, 'cancelled', 'cancelled', 0, message, 0, 0,
      { success: false, output_path: null, message, error: formatBackupProgressMessage(locale, 'backup.job_cancelled'),
        duration_ms: null, requires_restart: false, ...(stats === undefined ? {} : { stats }) });
  }
  _warn(message: string, error: unknown): void { this._ctx.logger('backup').warn(`${message}: ${ioMessage(error)}`); }
  _persistQuietly(id: string): boolean {
    try { this.persistJob(id); return true; }
    catch (e) { this._warn('持久化任务时出错', e); return false; }
  }
  _deleteQuietly(id: string): void {
    try { this.deletePersistedJob(id); }
    catch (e) {
      this._warn('删除持久化任务时出错', e);
      // Never offer an old failure again if the final record can still be replaced.
      this._persistQuietly(id);
    }
  }
}

class JobContext implements BackupJobContext {
  readonly _manager: Jobs;
  readonly job_id: string;
  private readonly state: JobState;
  constructor(manager: Jobs, state: JobState) {
    this._manager = manager;
    this.state = state;
    this.job_id = state.event.job_id;
  }
  // Resume keeps the job ID. Callbacks still held by the previous worker own only its old state.
  private get current(): boolean { return this._manager._states.get(this.job_id) === this.state; }
  private get active(): boolean { return this.current && !terminal(this.state.event.status); }
  isCancelled(): boolean { return !this.current || this.state.cancelled; }
  checkContinue(): void { if (this.isCancelled()) throw new CommandError('任务已被取消'); }
  markRunning(phase: BackupJobPhase, progress: number, message: string | null, processed: number, total: number): void {
    if (this.current) this._manager._update(this.job_id, 'running', phase, progress, message, processed, total);
  }
  complete(message: string | null, processed: number, total: number, result: BackupJobResultPayload): void {
    if (this.current) this._manager._update(this.job_id, 'completed', 'completed', 100, message, processed, total, result);
  }
  fail(error: string, stats?: BackupJobResultPayload['stats']): void {
    if (this.current) this._manager.markFailure(this.job_id, error, stats);
  }
  cancelled(message: string | null, stats?: BackupJobResultPayload['stats']): void {
    if (this.current) this._manager.markCancelled(this.job_id, message, stats);
  }
  emitLegacyProgress(progress: ImportProgress): void { if (this.active) this._manager.emitLegacyProgress(progress); }
  setParams(params: BackupJobParams): void {
    if (!this.active) return;
    this.state.params = structuredClone(params);
    if (params.backup_type === 'incremental') { this._manager.requestCancel(this.job_id); this.fail(INCREMENTAL_BACKUP_DISABLED_MESSAGE); }
  }
  initCheckpoint(total: number): void {
    if (this.active) this.state.checkpoint = { processed_items: [], last_updated: utcNow(), current_index: 0, total_items: total };
  }
  updateCheckpoint(item: string): void {
    if (!this.active) return;
    const checkpoint = this.state.checkpoint;
    if (checkpoint) {
      if (!checkpoint.processed_items.includes(item)) checkpoint.processed_items.push(item);
      checkpoint.current_index = checkpoint.processed_items.length; checkpoint.last_updated = utcNow();
    }
    this._manager._persistQuietly(this.job_id);
  }
  updateZipCheckpoint(current: number, total: number): void {
    if (!this.active) return;
    if (!this.state.checkpoint) this.initCheckpoint(total);
    Object.assign(this.state.checkpoint!, { processed_items: [], current_index: current, total_items: total, last_updated: utcNow() });
    this._manager._persistQuietly(this.job_id);
  }
  setPartialOutput(path: string): void {
    if (!this.active) return;
    const checkpoint = this.state.checkpoint;
    if (checkpoint) { checkpoint.partial_output = path; checkpoint.last_updated = utcNow(); }
  }
  getProcessedItems(): string[] { return [...(this.state.checkpoint?.processed_items ?? [])]; }
  isItemProcessed(item: string): boolean { return this.getProcessedItems().includes(item); }
  getCheckpoint(): JobCheckpoint | null { return structuredClone(this.state.checkpoint ?? null); }
  restoreCheckpoint(checkpoint: JobCheckpoint): void {
    if (this.active) this.state.checkpoint = structuredClone(checkpoint);
  }
  setMaxDuration(durationMs: number | null): void {
    if (this.active) this.state.maxDuration = durationMs;
  }
}

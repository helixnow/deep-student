/**
 * automations.rs:7–100、2635–2900、3343–3560、3641–3710、4820–5000、5398–5635 —
 * 调度器状态机、每轮 tick、到期/重试派发与手动运行（run_now）。
 *
 * 跨 lane 的副作用（OS 通知、VFS 待办、headless agent turn）不在本文件实现：
 * 它们由 {@link AutomationDispatchPort} 注入，索引层用已发布的服务装配；
 * 服务缺失时由装配层显式记录/报错，不做静默降级。
 */
import { StorageError } from '../../../platform/storage/errors.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { AppError } from '../../../platform/errors/api.ts';
import { ChatV2Error } from '../../chat/api.ts';
import { errorMessage } from './automation-errors.ts';
import {
  ActiveAutomationRunGuard, AgentAutomationRunGuard, cancelAllAutomationRunTokens,
} from './automation-run-guard.ts';
import {
  type AutomationDefinition, type ClaimedAutomationRun, type RunFinalizeOutcome,
  automationRunIsRunning, automationVersionConflictError,
  claimRetryRun, claimScheduledRun, completeRun, createManualRun, dueRetryIds, effectiveAgentPrompt,
  finalizeOnceAutomation, initializeNextRun, loadAutomations, loadRunDeliveries,
  recoverStaleAutomationRuns, repairSkewedNextRun, reserveIsolatedTarget, retryOrFinishRun, updateAutomationAgentSessionId,
} from '../repository/automations.ts';
import { parseTimestampMillis } from './automation-schedule.ts';
import {
  heartbeatIsSilent, notificationFailedFallbackBody, notificationSuccessBody,
  notificationTitleFailed, notificationTitleSuccess, notificationTitleRunning,
  truncateForNotification, truncatePromptForNotification, type NotificationLang,
} from './automation-notifications.ts';
import type { HeadlessRunner } from './headless-runner.ts';
import type { HeadlessTurnRequest, HeadlessTurnResult } from '../api.ts';

// Preserve the existing grace for "skip" independently of timer resolution.
const SKIP_GRACE_MS = 30_000;
/** catch_up_all 单 tick 单任务最多补跑的错过槽位数。 */
export const CATCH_UP_BATCH = 5;

export interface AutomationLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

// ------------------------------------------------------------------ 调度器状态

/**
 * 调度器的暂停与退出标记（Rust 里是进程级静态量）。这里每个插件实例一份：重装后的调度器从未暂停、
 * 未退出开始；旧实例的在途运行仍按旧实例的退出标记收尾。
 */
export class AutomationSchedulerState {
  private paused = false;
  private exiting = false;

  /** Installed only after startup is ready. */
  onScheduleChange?: (resume?: boolean) => void;

  pause(): void { this.paused = true; this.onScheduleChange?.(); }
  resume(): void { this.paused = false; this.onScheduleChange?.(true); }
  isPaused(): boolean { return this.paused; }

  /** `mark_automation_app_exiting`：此后不再派发；在途运行以 shutdown 取消，留给下次启动恢复。 */
  markAppExiting(): void {
    this.exiting = true;
    this.onScheduleChange?.();
    cancelActiveAutomationRuns('shutdown');
  }

  isExiting(): boolean { return this.exiting; }

  /** tick / run_now 是否允许派发（暂停或退出时禁止）。 */
  dispatchAllowed(): boolean { return !this.paused && !this.exiting; }
}

/** 取消全部在跑的自动化 token（Kill Switch emergency_stop）。 */
export function cancelActiveAutomationRunsForEmergencyStop(): number {
  return cancelActiveAutomationRuns('emergency_stop');
}

function cancelActiveAutomationRuns(reason: string): number {
  const count = cancelAllAutomationRunTokens();
  if (count > 0) automationLog?.warn(`[AutomationScheduler] cancelled ${count} active automation run token(s) (${reason})`);
  return count;
}

let automationLog: AutomationLog | null = null;

/** 供紧急停止等无 ctx 路径记录日志；由插件装配时注入。 */
export function setAutomationRuntimeLogger(log: AutomationLog | null): void {
  automationLog = log;
}

// ------------------------------------------------------------------ 派发端口

export interface RunNotificationRequest {
  runId: string;
  attempt: number;
  status: string;
  title: string;
  body: string;
  suppressIfWindowActive: boolean;
}

export interface RunNotificationOutcome {
  handled: boolean;
  deliveredOs: boolean;
}

/** automations.rs:4100–4124 的 `chat_v2_automation_run_completed` 载荷。 */
export interface AutomationRunCompletedPayload {
  automationId: string;
  automationName: string;
  sessionId: string | null;
  runId: string;
  attempt: number;
  status: string;
  summary: string;
  heartbeat: boolean;
  osNotificationDelivered: boolean;
}

export interface AutomationDispatchPort {
  /**
   * Kill Switch 准入：未通过时抛出 CommandError（文案与 L04
   * `admit_or_block_from_app` 一致），确保 IPC 正常 settle。
   */
  ensureKillSwitchAllowed(): void;
  /** 发出 `chat_v2://automations_changed`。 */
  emitChanged(action: string, automationId: string): void;
  notificationLanguage(): NotificationLang;
  /**
   * 拉起一轮 headless turn。取消应通过 resolve 的 status='cancelled' 表达；
   * 抛错只表示基础设施级失败（Rust `ChatV2Error::Cancelled` 也按 cancelled 处理）。
   */
  runHeadlessTurn: HeadlessRunner['runHeadlessTurn'];
  /**
   * 创建待办并写入 todo 回执。调度器单独调用 sendRunNotification 发送到点提醒。
   */
  deliverNotify(claimed: ClaimedAutomationRun, nowMs: number): Promise<{ delivered: string[] }>;
  /** 投递一条 run 相关通知（at-most-once + 策略/窗口抑制）。 */
  sendRunNotification(request: RunNotificationRequest): Promise<RunNotificationOutcome>;
  /** 补投历史遗留的 `notification_pending` 回执（automations.rs:5296–5380）。 */
  deliverPendingNotifications(): Promise<number>;
  emitRunCompleted(payload: AutomationRunCompletedPayload): void;
  /** 心跳空转纯 DB 预检；失败按“有待办”处理（fail-open）。 */
  heartbeatIdlePrecheck?(automation: AutomationDefinition): boolean | Promise<boolean>;
}

export interface AutomationRuntimeDeps {
  db: DatabaseHandle;
  dispatch: AutomationDispatchPort;
  log: AutomationLog;
  now(): number;
  scheduler: AutomationSchedulerState;
}

function onceFinalizeHooks(deps: AutomationRuntimeDeps) {
  return {
    info: (message: string) => deps.log.info(message),
    warn: (message: string) => deps.log.warn(message),
    emitChanged: (action: string, automationId: string) => deps.dispatch.emitChanged(action, automationId),
  };
}

function finalizeOnce(deps: AutomationRuntimeDeps, automation: AutomationDefinition): void {
  finalizeOnceAutomation(deps.db, automation, onceFinalizeHooks(deps));
}

// ------------------------------------------------------------------ 每轮 tick

/** A failed initial write has no durable deadline to wake the scheduler. */
function transientStorageFailure(error: unknown): boolean {
  return error instanceof StorageError && (error.code === 'BUSY' || error.code === 'MAINTENANCE'
    || /^SQLITE_(BUSY|LOCKED|IOERR)(_|$)/.test(error.sqliteCode ?? ''));
}

/** Returns the retry deadline for a transient failure to initialize a definition. */
export async function tickAutomations(deps: AutomationRuntimeDeps): Promise<number | null> {
  let retryAt: number | null = null;
  if (!deps.scheduler.dispatchAllowed()) return retryAt;
  // 错误隔离：孤儿恢复 / 补投通知失败不阻断本轮到期调度，下一 tick 自然重试。
  try {
    recoverStaleAutomationRuns(deps.db, deps.now(), onceFinalizeHooks(deps));
  } catch (error) {
    deps.log.warn(`[AutomationScheduler] stale run recovery failed this tick: ${errorMessage(error)}`);
  }
  try {
    await deps.dispatch.deliverPendingNotifications();
  } catch (error) {
    deps.log.warn(`[AutomationScheduler] pending notification delivery failed this tick: ${errorMessage(error)}`);
  }

  if (!deps.scheduler.dispatchAllowed()) return retryAt;
  const nowMs = deps.now();
  for (const runId of dueRetryIds(deps.db, nowMs)) {
    let claimed: ClaimedAutomationRun | null;
    try {
      claimed = claimRetryRun(deps.db, runId, nowMs);
    } catch (error) {
      deps.log.warn(`[AutomationScheduler] failed to claim retry run '${runId}': ${errorMessage(error)}`);
      continue;
    }
    if (claimed !== null) await processDueAutomation(deps, claimed, nowMs);
    if (!deps.scheduler.dispatchAllowed()) return retryAt;
  }

  for (const automation of loadAutomations(deps.db)) {
    if (!deps.scheduler.dispatchAllowed()) return retryAt;
    if (!automation.enabled) continue;
    // 单个自动化的调度错误只记录并跳过，不能打断整个 tick。
    try {
      await tickAutomation(deps, automation, nowMs);
    } catch (error) {
      if (automation.next_run_at === null && transientStorageFailure(error)) retryAt ??= deps.now() + 30_000;
      deps.log.warn(`[AutomationScheduler] scheduling tick failed for automation '${automation.id}': ${errorMessage(error)}`);
    }
  }
  return retryAt;
}

async function tickAutomation(deps: AutomationRuntimeDeps, automation: AutomationDefinition, nowMs: number): Promise<void> {
  if (automation.next_run_at === null) {
    initializeNextRun(deps.db, automation);
    return;
  }
  let expectedNextRunAt = automation.next_run_at;
  const repaired = repairSkewedNextRun(deps.db, automation, expectedNextRunAt, nowMs);
  if (repaired !== null) {
    deps.log.warn(`[AutomationScheduler] next_run_at of '${automation.id}' (${expectedNextRunAt}) exceeds the schedule's max gap; clock skew or stale data suspected, recomputed to ${repaired}`);
    expectedNextRunAt = repaired;
  }
  const maxSlots = automation.catch_up_policy === 'catch_up_all' ? CATCH_UP_BATCH : 1;
  for (let slot = 0; slot < maxSlots; slot += 1) {
    const scheduledFor = parseTimestampMillis(expectedNextRunAt);
    if (scheduledFor === null) throw AppError.internal('Invalid automation timestamp');
    if (scheduledFor > nowMs) break;
    const claimed = claimScheduledRun(deps.db, automation.id, expectedNextRunAt, nowMs);
    if (claimed === null) break;
    const advancedNext = claimed.automation.next_run_at;
    const lateness = nowMs - scheduledFor;
    if (automation.catch_up_policy === 'skip' && lateness > SKIP_GRACE_MS) {
      completeRun(deps.db, claimed.run_id, claimed.attempt, 'skipped', [], null,
        'Skipped by catch-up policy after the app was unavailable', null);
      // once 的时点被 skip 消耗后同样进入“已完成”暂停态。
      finalizeOnce(deps, claimed.automation);
    } else {
      await processDueAutomation(deps, claimed, nowMs);
    }
    if (advancedNext === null || !deps.scheduler.dispatchAllowed()) break;
    expectedNextRunAt = advancedNext;
  }
}

// ------------------------------------------------------------------ 单次派发

// 进程退出时保留租约交给下次启动。每次异步操作后，旧执行都必须重新取得
// 当前尝试仍在运行的证据，不能凭先前的 claim 或端口返回值继续产生副作用。
function ownsAttempt(deps: AutomationRuntimeDeps, claimed: ClaimedAutomationRun): boolean {
  if (deps.scheduler.isExiting()) return false;
  try {
    return automationRunIsRunning(deps.db, claimed.run_id, claimed.attempt);
  } catch (error) {
    deps.log.warn(`[AutomationScheduler] cannot verify run '${claimed.run_id}', deferring to lease recovery: ${errorMessage(error)}`);
    return false;
  }
}

type AttemptResult = { status: string; sessionId: string | null } & (
  | { retry: true; error: string; notifyOnTerminal: boolean }
  | { retry: false; error: string | null; summary: string | null; delivered: string[] }
);

/** 只有仓储接受本次结果后，调用方才能回存会话、收尾一次性任务和发布完成事件。 */
function settleAttempt(
  deps: AutomationRuntimeDeps, claimed: ClaimedAutomationRun, result: AttemptResult,
): RunFinalizeOutcome {
  if (!ownsAttempt(deps, claimed)) return 'superseded';
  const { run_id: runId, attempt, automation } = claimed;
  try {
    if (result.retry) {
      return retryOrFinishRun(deps.db, runId, attempt, automation, result.status,
        result.sessionId, result.error, result.notifyOnTerminal);
    }
    return completeRun(deps.db, runId, attempt, result.status,
      result.delivered, result.sessionId, result.summary, result.error) ? 'finished' : 'superseded';
  } catch (error) {
    deps.log.error(`[AutomationScheduler] failed to persist ${result.status} for run '${runId}': ${errorMessage(error)}`);
    return 'superseded';
  }
}

/** automations.rs:3343–3560。 */
export async function processDueAutomation(
  deps: AutomationRuntimeDeps, claimed: ClaimedAutomationRun, nowMs: number,
): Promise<void> {
  const automation = claimed.automation;
  if (deps.scheduler.isExiting()) return;
  let allowed = deps.scheduler.dispatchAllowed();
  if (allowed) {
    try {
      deps.dispatch.ensureKillSwitchAllowed();
    } catch {
      allowed = false;
    }
  }
  if (!allowed) {
    const outcome = settleAttempt(deps, claimed, {
      status: 'cancelled', retry: false, delivered: [], sessionId: null, error: null,
      summary: 'Skipped: AgentKillSwitch / automation scheduler paused',
    });
    if (outcome === 'finished') {
      finalizeOnce(deps, automation);
      deps.dispatch.emitChanged('run_cancelled', automation.id);
    }
    return;
  }

  if (automation.action_type === 'agent_turn') {
    dispatchAgentTurn(deps, claimed);
    return;
  }
  await dispatchNotify(deps, claimed, nowMs);
}

function dispatchAgentTurn(deps: AutomationRuntimeDeps, claimed: ClaimedAutomationRun): void {
  const automation = claimed.automation;
  let guard: ReturnType<typeof AgentAutomationRunGuard.tryAcquire>;
  try {
    guard = AgentAutomationRunGuard.tryAcquire(automation.id);
  } catch (error) {
    void handleSpawnError(deps, claimed, errorMessage(error));
    return;
  }
  if (guard === null) {
    void handleSpawnError(deps, claimed, `Automation '${automation.id}' is already running (single-flight)`);
    return;
  }
  startGuardedAgentTurn(deps, claimed, guard);
}

function startGuardedAgentTurn(
  deps: AutomationRuntimeDeps, claimed: ClaimedAutomationRun,
  guard: AgentAutomationRunGuard,
): void {
  const automation = claimed.automation;
  // automations.rs:3798–3820：先登记活跃 token，再后台执行；取消命令通过该
  // token 中止 headless turn。执行前 executeAgentTurnAutomation 会重新核对 run
  // 仍为 running，覆盖“claim 之后、token 登记之前已被取消”的窗口。
  const { guard: activeGuard, token } = ActiveAutomationRunGuard.register(claimed.run_id);
  const started = executeAgentTurnAutomation(deps, claimed, token.signal);
  started.then(
    () => deps.log.info(`[AutomationScheduler] fired agent_turn automation '${automation.name}' run=${claimed.run_id}`),
    (error: unknown) => { void handleSpawnError(deps, claimed, errorMessage(error)); },
  ).finally(() => {
    activeGuard.release();
    guard.release();
    deps.scheduler.onScheduleChange?.();
  });
}

async function handleSpawnError(
  deps: AutomationRuntimeDeps, claimed: ClaimedAutomationRun, error: string,
): Promise<void> {
  const automation = claimed.automation;
  deps.log.warn(`[AutomationScheduler] agent_turn automation '${automation.name}' failed to start: ${error}`);
  const permanent = isPermanentHeadlessFailure(error, undefined, 'spawn_error');
  const outcome = settleAttempt(deps, claimed, permanent
    ? { status: 'spawn_error', retry: false, sessionId: null, error, summary: null,
      delivered: automation.heartbeat ? [] : ['notification_pending'] }
    : { status: 'spawn_error', retry: true, sessionId: null, error, notifyOnTerminal: !automation.heartbeat });
  if (outcome === 'superseded') return;
  if (outcome === 'retry_scheduled') {
    deps.dispatch.emitChanged('run_completed', automation.id);
    return;
  }
  finalizeOnce(deps, automation);
  // spawn_error 终态不做窗口活跃抑制（automations.rs:3395–3420）。
  const delivered = !automation.heartbeat && await sendAgentNotice(deps, claimed, 'spawn_error', () => ({
    title: notificationTitleFailed(deps.dispatch.notificationLanguage(), automation.name),
    body: truncateForNotification(error, 120), suppressIfWindowActive: false,
  }));
  publishAgentResult(deps, claimed, 'spawn_error', null, truncateForNotification(error, 160), delivered);
}

async function sendAgentNotice(
  deps: AutomationRuntimeDeps, claimed: ClaimedAutomationRun, status: string,
  content: () => Pick<RunNotificationRequest, 'title' | 'body' | 'suppressIfWindowActive'>,
): Promise<boolean> {
  try {
    return (await deps.dispatch.sendRunNotification({
      runId: claimed.run_id, attempt: claimed.attempt, status, ...content(),
    })).deliveredOs;
  } catch (error) {
    deps.log.warn(`[AutomationScheduler] ${status} notification failed for run '${claimed.run_id}': ${errorMessage(error)}`);
    return false;
  }
}

function publishAgentResult(
  deps: AutomationRuntimeDeps, claimed: ClaimedAutomationRun, status: string,
  sessionId: string | null, summary: string, osNotificationDelivered: boolean,
): void {
  const { automation, run_id: runId, attempt } = claimed;
  try {
    deps.dispatch.emitRunCompleted({
      automationId: automation.id, automationName: automation.name, sessionId, runId, attempt,
      status, summary, heartbeat: automation.heartbeat, osNotificationDelivered,
    });
  } catch (error) {
    deps.log.warn(`[AutomationScheduler] failed to emit run_completed for run '${runId}': ${errorMessage(error)}`);
  }
  deps.dispatch.emitChanged('run_completed', automation.id);
}

function currentDeliveries(deps: AutomationRuntimeDeps, claimed: ClaimedAutomationRun): string[] | null {
  if (!ownsAttempt(deps, claimed)) return null;
  try {
    return loadRunDeliveries(deps.db, claimed.run_id);
  } catch (error) {
    deps.log.warn(`[AutomationScheduler] failed to load deliveries for run '${claimed.run_id}': ${errorMessage(error)}`);
    return null;
  }
}

const REMINDER_CHANNELS = ['notification', 'todo'] as const;

async function dispatchNotify(deps: AutomationRuntimeDeps, claimed: ClaimedAutomationRun, nowMs: number): Promise<void> {
  const { automation, run_id: runId, attempt } = claimed;
  // 跨重试和重启复用逐渠道回执。端口抛错也可能已经落库，下一步必须重新读取。
  let delivered = currentDeliveries(deps, claimed);
  if (delivered === null) return;
  for (const channel of REMINDER_CHANNELS) {
    if (delivered.includes(channel)) continue;
    try {
      if (channel === 'notification') {
        const lang = deps.dispatch.notificationLanguage();
        await deps.dispatch.sendRunNotification({
          runId, attempt, status: 'running', title: notificationTitleRunning(lang, automation.name),
          body: truncatePromptForNotification(automation.prompt, lang), suppressIfWindowActive: false,
        });
      } else {
        await deps.dispatch.deliverNotify(claimed, nowMs);
      }
    } catch (error) {
      deps.log.warn(`[AutomationScheduler] ${channel} delivery failed for run '${runId}': ${errorMessage(error)}`);
    }
    delivered = currentDeliveries(deps, claimed);
    if (delivered === null) return;
  }

  const receipts = delivered;
  const missing = REMINDER_CHANNELS.filter((channel) => !receipts.includes(channel));
  const outcome = settleAttempt(deps, claimed, missing.length === 0
    ? { status: 'success', retry: false, delivered, sessionId: null, summary: automation.prompt, error: null }
    : {
      status: 'error', retry: true, sessionId: null, notifyOnTerminal: false,
      error: missing.length === 2 ? 'Notification and todo delivery both failed'
        : missing[0] === 'notification' ? 'Notification delivery failed' : 'Todo delivery failed',
    });
  if (outcome === 'superseded') return;
  if (outcome === 'finished') finalizeOnce(deps, automation);
  deps.dispatch.emitChanged('run_completed', automation.id);
}

// ------------------------------------------------------------------ agent_turn 执行与终态

/** automations.rs:3823–4140：headless turn、状态映射、named 回存、终态与完成事件。 */
async function executeAgentTurnAutomation(
  deps: AutomationRuntimeDeps, claimed: ClaimedAutomationRun, cancellationToken: AbortSignal,
): Promise<void> {
  const automation = claimed.automation;
  if (!ownsAttempt(deps, claimed)) return;

  if (automation.heartbeat && claimed.trigger_type !== 'manual') {
    let idle = false;
    if (deps.dispatch.heartbeatIdlePrecheck !== undefined) {
      try {
        idle = await deps.dispatch.heartbeatIdlePrecheck(automation);
      } catch (error) {
        // Rust debug：预检失败 fail-open，照常执行 LLM 检查。
        deps.log.info(`[AutomationScheduler] heartbeat '${automation.name}' idle precheck failed (${errorMessage(error)}); falling back to LLM run`);
        idle = false;
      }
    }
    if (!ownsAttempt(deps, claimed)) return;
    if (cancellationToken.aborted || !deps.scheduler.dispatchAllowed()) {
      finishSilentTurn(deps, claimed, 'cancelled');
      return;
    }
    if (idle) {
      deps.log.info(`[AutomationScheduler] heartbeat '${automation.name}' idle precheck found no due reviews or todos; skipping LLM call for run=${claimed.run_id}`);
      finishSilentTurn(deps, claimed, 'heartbeat_ok');
      return;
    }
  }

  const lang = deps.dispatch.notificationLanguage();
  const sessionMode = automation.session_mode ?? 'isolated';
  const request: HeadlessTurnRequest = {
    prompt: effectiveAgentPrompt(automation),
    sessionMode,
    namedSessionId: sessionMode === 'named' ? automation.agent_session_id : null,
    modelId: automation.model_id,
    source: `automation:${automation.id}:${claimed.trigger_type}`,
    title: notificationTitleRunning(lang, automation.name),
    hardTimeoutSecs: automation.timeout_seconds,
    maxToolRounds: automation.trusted_profile?.maxToolRounds ?? null,
    trustedProfile: automation.trusted_profile,
    cancellationToken,
  };

  let result: HeadlessTurnResult | null = null;
  let thrown: unknown = null;
  try {
    const target = sessionMode === 'isolated' ? reserveIsolatedTarget(deps.db, claimed) : undefined;
    if (target === null) return;
    result = await deps.dispatch.runHeadlessTurn(request, target);
  } catch (error) {
    thrown = error;
  }

  if (cancellationToken.aborted) {
    finishSilentTurn(deps, claimed, 'cancelled');
    return;
  }

  let status: string;
  let summary: string;
  let rawError: string | null = null;
  let sessionId: string | null;
  if (result !== null) {
    sessionId = result.sessionId;
    if (result.status === 'completed') {
      if (automation.heartbeat && heartbeatIsSilent(result.summary)) {
        status = 'heartbeat_ok';
        summary = 'HEARTBEAT_OK';
        deps.log.info(`[AutomationScheduler] heartbeat '${automation.name}' reported OK; suppressing notification`);
      } else {
        status = 'success';
        summary = truncateForNotification(result.summary, 120);
      }
    } else {
      rawError = result.error ?? 'headless turn failed';
      status = result.status;
      summary = truncateForNotification(rawError, 160);
      deps.log.warn(`[AutomationScheduler] agent_turn automation '${automation.name}' ended with status=${result.status}: ${result.error ?? ''}`);
    }
  } else {
    sessionId = null;
    rawError = errorMessage(thrown);
    status = isCancellationError(thrown) ? 'cancelled' : 'error';
    summary = truncateForNotification(rawError, 160);
    deps.log.warn(`[AutomationScheduler] agent_turn automation '${automation.name}' failed: ${rawError}`);
  }

  const successful = status === 'success' || status === 'heartbeat_ok';
  const permanentFailure = !successful && status !== 'cancelled' && status !== 'timeout'
    && isPermanentHeadlessFailure(rawError ?? summary, thrown, result?.status);
  if (permanentFailure) {
    status = 'spawn_error';
  }
  const terminal = successful || permanentFailure || status === 'cancelled';
  const notifyOnTerminal = !automation.heartbeat && (status === 'success' || permanentFailure);
  const outcome = settleAttempt(deps, claimed, terminal
    ? {
      status, retry: false, delivered: notifyOnTerminal ? ['notification_pending'] : [],
      sessionId, summary: permanentFailure ? null : summary, error: successful ? null : summary,
    }
    : { status, retry: true, sessionId, error: summary, notifyOnTerminal: !automation.heartbeat });
  if (outcome === 'superseded') return;

  if (sessionMode === 'named' && sessionId !== null && status !== 'cancelled' && automation.agent_session_id !== sessionId) {
    try {
      updateAutomationAgentSessionId(deps.db, automation.id, automation.version, sessionId);
    } catch (error) {
      deps.log.warn(`[AutomationScheduler] failed to persist named session id for '${automation.id}': ${errorMessage(error)}`);
    }
  }
  const retryScheduled = outcome === 'retry_scheduled';
  if (outcome === 'finished') finalizeOnce(deps, automation);

  let osNotificationDelivered = false;
  if (status === 'success') {
    osNotificationDelivered = await sendAgentNotice(deps, claimed, status, () => ({
      title: notificationTitleSuccess(lang, automation.name),
      body: notificationSuccessBody(lang, summary, sessionId), suppressIfWindowActive: true,
    }));
  } else if (!successful && !retryScheduled && status !== 'cancelled' && !automation.heartbeat) {
    osNotificationDelivered = await sendAgentNotice(deps, claimed, status, () => ({
      title: notificationTitleFailed(lang, automation.name), body: summary, suppressIfWindowActive: true,
    }));
  }

  publishAgentResult(deps, claimed, retryScheduled ? 'retrying' : status, sessionId, summary, osNotificationDelivered);
}

// 已显式取消或正在退出时，settleAttempt 不会再写入。仅令牌被中止的紧急停止在此收尾。
function finishSilentTurn(
  deps: AutomationRuntimeDeps, claimed: ClaimedAutomationRun, status: 'cancelled' | 'heartbeat_ok',
): void {
  const summary = status === 'cancelled' ? 'Automation run cancelled' : 'HEARTBEAT_OK';
  const outcome = settleAttempt(deps, claimed, {
    status, retry: false, delivered: [], sessionId: null, summary,
    error: status === 'cancelled' ? summary : null,
  });
  if (outcome !== 'finished') return;
  finalizeOnce(deps, claimed.automation);
  publishAgentResult(deps, claimed, status, null, summary, false);
}

function isCancellationError(error: unknown): boolean {
  if (error instanceof ChatV2Error && error.kind === 'Cancelled') return true;
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'CancelledError');
}

const PERMANENT_FAILURE_PATTERNS: readonly RegExp[] = [
  /requires the headless pipeline/i,
  /headless pipeline.*not published/i,
  /headless.*runner is not available/i,
  /runtime is not installed/i,
  /not published/i,
  /没有可用的文本或多模态生成模型/,
  /能力规划未解析到可执行模型/,
  /no enabled.*(?:model|api config)/i,
  /no (?:active|default|configured).*(?:model|api config)/i,
  /explicit persona model .* cannot serve/i,
  /requested model .* (?:not found|unavailable|does not exist)/i,
  /invalid session_mode/i,
  /prompt cannot be empty/i,
  /missing.*api[\s_-]?key/i,
  /invalid[\s_-]?api[\s_-]?key/i,
  /\b(?:401|403)\b.*\b(?:unauthorized|forbidden|invalid|key|auth)/i,
  /\b(?:unauthorized|forbidden)\b.*(?:api[\s_-]?key|token|credential)/i,
];

/**
 * Distinguishes permanent configuration/infrastructure failures (missing runner,
 * unconfigured model, invalid credentials, validation errors) from transient runtime
 * failures so permanent failures finalize immediately as terminal `spawn_error`
 * instead of silently spinning in `retrying`.
 */
export function isPermanentHeadlessFailure(
  errorText: string,
  thrown?: unknown,
  resultStatus?: string,
): boolean {
  if (resultStatus === 'spawn_error') {
    // Single-flight contention is transient and safe to retry; all other spawn_errors are permanent.
    if (/already running \(single-flight\)/i.test(errorText)) return false;
    return true;
  }
  if (thrown instanceof ChatV2Error && thrown.kind === 'Validation') return true;
  if (typeof thrown === 'object' && thrown !== null && 'error_type' in thrown) {
    const errorType = (thrown as { error_type?: unknown }).error_type;
    if (errorType === 'Validation' || errorType === 'Configuration') return true;
  }
  return PERMANENT_FAILURE_PATTERNS.some((pattern) => pattern.test(errorText));
}

// ------------------------------------------------------------------ run_now

/** automations.rs:4839–4960（命令路径，`agent_facing=false`）。 */
export function runAutomationNow(
  deps: AutomationRuntimeDeps, automationId: string, expectedVersion: number,
): Record<string, unknown> {
  if (!deps.scheduler.dispatchAllowed()) {
    throw AppError.validation('Automation dispatch is paused (AgentKillSwitch / scheduler pause). Resume agents and automations first.');
  }
  deps.dispatch.ensureKillSwitchAllowed();
  const automation = loadAutomations(deps.db).find((entry) => entry.id === automationId);
  if (automation === undefined) {
    throw AppError.not_found(`Automation '${automationId}' not found`);
  }
  if (automation.version !== expectedVersion) {
    throw automationVersionConflictError(automationId, expectedVersion, automation);
  }
  let result: Record<string, unknown>;
  if (automation.action_type === 'agent_turn') {
    result = startAgentTurnNow(deps, automationId, expectedVersion);
  } else {
    const claimed = createManualRun(deps.db, automationId, expectedVersion);
    const nowMs = deps.now();
    const started = Promise.resolve().then(() => processDueAutomation(deps, claimed, nowMs));
    started.catch((error: unknown) => {
      deps.log.warn(`[AutomationScheduler] manual notify run '${claimed.run_id}' delivery task failed (lease recovery will finalize it): ${errorMessage(error)}`);
    });
    result = { status: 'started', automationId, runId: claimed.run_id };
  }
  deps.dispatch.emitChanged('run_now', automationId);
  return result;
}

function startAgentTurnNow(
  deps: AutomationRuntimeDeps, automationId: string, expectedVersion: number,
): Record<string, unknown> {
  const guard = AgentAutomationRunGuard.tryAcquire(automationId);
  if (guard === null) {
    throw AppError.validation(`Automation '${automationId}' is already running (single-flight)`);
  }
  let claimed: ClaimedAutomationRun;
  try {
    claimed = createManualRun(deps.db, automationId, expectedVersion);
  } catch (error) {
    guard.release();
    throw error;
  }
  startGuardedAgentTurn(deps, claimed, guard);
  return { status: 'started', automationId, timeoutSecs: claimed.automation.timeout_seconds };
}

/** automations.rs:1250–1268 的版本冲突（沿用 repository 的固定文案与 code）。 */

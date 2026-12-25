/**
 * chat_v2/pipeline/helpers.rs — stream watchdog idle bookkeeping.
 *
 * The watchdog measures idle time with a monotonic clock. That clock keeps
 * running while the process is merely frozen (device suspend / background
 * freezer), so the first watchdog tick after resume would otherwise see a huge
 * idle value and abort a healthy stream. A stalled tick re-bases idle time so
 * the stream gets a fresh window measured from resume.
 */
import { ChatV2Error } from '../../chat/api.ts';
import { resolveQuirks, type ApiConfig, type LlmStreamHooks, type StreamEventSink } from '../../llm/api.ts';
import { rustTrim } from '../../../platform/util/portable.ts';
import { parseU64 } from './budget.ts';
import { LLM_STREAM_MAX_TOTAL_SECS, LLM_STREAM_TIMEOUT_SECS } from './constants.ts';
import type { LegacyChatMessage } from './microcompact.ts';
import { countRequestImages } from './retrieval-images.ts';

/** Watchdog tick interval. */
export const STREAM_WATCHDOG_TICK_MS = 10_000;
/** A tick gap this long means the process was not scheduled at all. */
export const STREAM_WATCHDOG_STALL_GAP_MS = 30_000;
const STREAM_CANCEL_DRAIN_MS = 5_000;
const HEAVY_TURN_FIRST_TOKEN_MS = 120_000;

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
    timer.unref();
  }
}

export function needsExtendedFirstTokenWindow(enableThinking: boolean, messages: readonly LegacyChatMessage[], config: ApiConfig | null): boolean {
  return enableThinking || (config !== null && resolveQuirks(config).runtime_reasoning.force_enabled)
    || countRequestImages(messages) > 0;
}

export function loadStreamIdleConfig(read: (key: string) => string | null, heavyTurn = false) {
  const safe = (key: string) => { try { return read(key); } catch { return null; } };
  const timeout = parseU64(safe('chat.stream.timeout_ms') ?? '');
  const maxSecs = BigInt(LLM_STREAM_MAX_TOTAL_SECS);
  const seconds = timeout === null ? 0n : (timeout + 999n) / 1000n;
  const override = seconds === 0n ? null : Number(seconds > maxSecs ? maxSecs + 1n : seconds) * 1000;
  const idleMs = override ?? LLM_STREAM_TIMEOUT_SECS * 1000;
  const rawCancel = safe('chat.stream.auto_cancel_on_timeout');
  return {
    idleMs,
    firstTokenMs: override ?? (heavyTurn ? HEAVY_TURN_FIRST_TOKEN_MS : idleMs),
    cancelOnIdle: rawCancel === null || !['0', 'false'].includes(rustTrim(rawCancel).replace(/[A-Z]/g, c => c.toLowerCase())),
  };
}

type IdlePhase = 'first-token' | 'mid-stream';

/** A fresh clock for every provider attempt. Metadata refreshes idle without ending first-token grace. */
export class StreamActivity {
  private now = () => performance.now();
  private abandoned?: AbortSignal;
  private lastActivity = 0;
  private firstDeltaAt: number | null = null;

  reset(now: () => number, abandoned: AbortSignal): void {
    this.now = now;
    this.abandoned = abandoned;
    this.lastActivity = now();
    this.firstDeltaAt = null;
  }

  get phase(): IdlePhase { return this.firstDeltaAt === null ? 'first-token' : 'mid-stream'; }
  timingSince(started: number): { durationMs: number; firstTokenMs: number | null } {
    return { durationMs: Math.max(0, Math.round(this.now() - started)),
      firstTokenMs: this.firstDeltaAt === null ? null : Math.max(0, Math.round(this.firstDeltaAt - started)) };
  }
  idleElapsedMs = (): number => Math.max(0, this.now() - this.lastActivity);

  bind(hooks: LlmStreamHooks): Required<LlmStreamHooks> {
    const track = <T extends unknown[]>(forward?: (...args: T) => void, isDelta?: (...args: T) => boolean) =>
      (...args: T) => {
        if (this.abandoned?.aborted) return;
        this.lastActivity = this.now();
        if (this.firstDeltaAt === null && isDelta?.(...args)) this.firstDeltaAt = this.lastActivity;
        forward?.(...args);
      };
    const nonEmpty = (value: string) => value !== '';
    const toolActivity = () => true;
    return {
      onContentChunk: track(hooks.onContentChunk, nonEmpty),
      onReasoningChunk: track(hooks.onReasoningChunk, nonEmpty),
      onToolCallStart: track(hooks.onToolCallStart, toolActivity),
      onToolCallArgsDelta: track(hooks.onToolCallArgsDelta, (_id, delta) => nonEmpty(delta)),
      onToolCall: track(hooks.onToolCall, toolActivity),
      onToolResult: track(hooks.onToolResult, toolActivity),
      onResponseReasoningItem: track(hooks.onResponseReasoningItem),
      onThoughtSignature: track(hooks.onThoughtSignature),
      onUsage: track(hooks.onUsage),
      onWebSearch: track(hooks.onWebSearch),
      onComplete: track(hooks.onComplete),
    };
  }
}

export class StreamIdleTracker {
  private frozenBaselineMs = 0;

  /**
   * Returns effective idle time in milliseconds, or null for a stalled tick
   * whose idle value must not be judged (the process just resumed).
   */
  observe(rawIdleMs: number, tickGapMs: number): number | null {
    if (rawIdleMs < this.frozenBaselineMs) this.frozenBaselineMs = 0;
    if (tickGapMs >= STREAM_WATCHDOG_STALL_GAP_MS) {
      this.frozenBaselineMs = rawIdleMs;
      return null;
    }
    return Math.max(0, rawIdleMs - this.frozenBaselineMs);
  }
}

/** Log surface matching helpers.rs watchdog logs. */
export interface StreamWatchdogLog {
  info(message: string): void;
  warn(message: string): void;
}

let watchdogLogger: StreamWatchdogLog = { info() {}, warn() {} };

export function configureStreamWatchdogLogger(logger: StreamWatchdogLog): void {
  watchdogLogger = logger;
}

/** helpers.rs `LlmStreamWaitOutcome`. */
export type LlmStreamWaitOutcome<T> =
  | { kind: 'completed'; outcome: { ok: true; value: T } | { ok: false; error: unknown } }
  | { kind: 'idleTimeout'; idleSecs: number }
  | { kind: 'totalTimeout'; totalSecs: number };

/**
 * helpers.rs `wait_llm_stream_with_idle_timeout`: wait for the provider future
 * while a 10s watchdog tick enforces an idle limit and an absolute cap.
 *
 * `now` is injectable so tests can model a suspended process: the clock jumps
 * but no tick runs, and the first tick after resume re-bases the idle window.
 */
export async function waitLlmStreamWithIdleTimeout<T>(
  future: Promise<T>,
  idleLimitMs: number | (() => number),
  totalLimitMs: number,
  cancelOnIdle: boolean,
  idleElapsed: () => number,
  now: () => number = () => performance.now(),
  abort?: AbortController,
): Promise<LlmStreamWaitOutcome<T>> {
  const started = now();
  let lastTick = started;
  const tracker = new StreamIdleTracker();
  let idleWarned = false;

  return new Promise<LlmStreamWaitOutcome<T>>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => { if (timer !== undefined) clearTimeout(timer); };
    abort?.signal.addEventListener('abort', stop, { once: true });

    const finish = (outcome: LlmStreamWaitOutcome<T>): void => {
      if (settled) return;
      settled = true;
      stop();
      abort?.signal.removeEventListener('abort', stop);
      // Rust drops the pinned future on timeout, cancelling the provider call.
      if (outcome.kind !== 'completed') abort?.abort();
      resolve(outcome);
    };

    future.then(
      value => finish({ kind: 'completed', outcome: { ok: true, value } }),
      error => finish({ kind: 'completed', outcome: { ok: false, error } }),
    );

    const schedule = (): void => {
      timer = setTimeout(onTick, STREAM_WATCHDOG_TICK_MS);
      unrefTimer(timer);
    };

    const onTick = (): void => {
      if (settled) return;
      const current = now();
      const tickGap = Math.max(0, current - lastTick);
      lastTick = current;
      const effective = tracker.observe(idleElapsed(), tickGap);
      const idleLimit = typeof idleLimitMs === 'number' ? idleLimitMs : idleLimitMs();
      if (effective === null) {
        idleWarned = false;
        watchdogLogger.info('[ChatV2::pipeline] LLM stream watchdog resumed after a '
          + `${Math.floor(tickGap / 1000)}s scheduling gap (process frozen/suspended); `
          + 'idle window restarted');
      } else if (effective >= idleLimit) {
        if (cancelOnIdle) {
          finish({ kind: 'idleTimeout', idleSecs: Math.floor(effective / 1000) });
          return;
        }
        if (!idleWarned) {
          idleWarned = true;
          watchdogLogger.warn(`[ChatV2::pipeline] LLM stream idle for `
            + `${Math.floor(effective / 1000)}s (limit ${Math.floor(idleLimit / 1000)}s); `
            + `auto_cancel_on_timeout=false, keep waiting until absolute limit `
            + `${Math.floor(totalLimitMs / 1000)}s`);
        }
      } else {
        idleWarned = false;
      }
      const total = current - started;
      if (total >= totalLimitMs) {
        finish({ kind: 'totalTimeout', totalSecs: Math.floor(total / 1000) });
        return;
      }
      schedule();
    };

    if (!abort?.signal.aborted) schedule();
  });
}

/** {@link runStreamWithWatchdog} outcome: the watchdog result, or the caller's cancel token winning the race. */
type StreamTimeoutOutcome = (
  | { kind: 'idleTimeout'; idleSecs: number; phase?: IdlePhase }
  | { kind: 'totalTimeout'; totalSecs: number }
) & { providerDrained?: false };

export type StreamWatchdogOutcome<T> = Extract<LlmStreamWaitOutcome<T>, { kind: 'completed' }>
  | StreamTimeoutOutcome | { kind: 'cancelled' };

export class StreamTimeoutError extends ChatV2Error<'Timeout'> {
  readonly details: { phase: IdlePhase | 'total'; timeoutSeconds: number; retryable: true };
  readonly providerDrained: boolean;

  constructor(outcome: StreamTimeoutOutcome, hasPartial: boolean) {
    const phase = outcome.kind === 'totalTimeout' ? 'total' : outcome.phase ?? 'first-token';
    const seconds = outcome.kind === 'totalTimeout' ? outcome.totalSecs : outcome.idleSecs;
    const description = phase === 'first-token' ? `The reply did not start after ${seconds} seconds of inactivity.`
      : phase === 'mid-stream' ? `The reply stopped updating for ${seconds} seconds.`
        : `The reply exceeded the ${seconds}-second time limit.`;
    const message = `${description} ${hasPartial ? 'You can continue from the partial reply.' : 'Please try again.'}`;
    super('Timeout', message);
    this.message = message;
    this.details = { phase, timeoutSeconds: seconds, retryable: true };
    this.providerDrained = outcome.providerDrained !== false;
  }
}

export interface StreamWatchdogRun<T> {
  /**
   * Starts the provider call. `abandoned` aborts once the call is given up (caller cancel or watchdog
   * timeout); from then on the call stands for Rust's dropped future and must not reach the frontend.
   */
  start(abandoned: AbortSignal): Promise<T>;
  /** Stops the upstream stream (revoke hooks, then `requestCancelStream`). Runs once, when the call is abandoned. */
  cancelUpstream(): void | Promise<void>;
  /** Caller cancel token; wins the race like Rust `select!` on `cancel_token.cancelled()`. */
  cancellation?: AbortSignal | null;
  idleLimitMs: number;
  totalLimitMs: number;
  cancelOnIdle: boolean;
  activity?: StreamActivity;
  firstTokenLimitMs?: number;
  idleElapsed?(): number;
  now?: () => number;
}

/**
 * The provider-call race shared by the chat pipelines (tool_loop.rs:1258/1400, multi_variant.rs:1495).
 *
 * Rust drops the provider future on cancel or timeout, which closes the HTTP stream before the caller moves
 * on. Cancel and drain the transport before retrying with the same stream key. If cancellation
 * stalls, return the timeout without allowing an automatic retry on that key.
 */
export async function runStreamWithWatchdog<T>(run: StreamWatchdogRun<T>): Promise<StreamWatchdogOutcome<T>> {
  const cancellation = run.cancellation ?? null;
  if (cancellation?.aborted) return { kind: 'cancelled' };
  const abandon = new AbortController();
  let upstream: Promise<void> | undefined;
  abandon.signal.addEventListener('abort', () => {
    upstream = (async () => { await run.cancelUpstream(); })().catch((error: unknown) => {
      watchdogLogger.warn(`[ChatV2::pipeline] LLM stream cancel request failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }, { once: true });
  let removeCancel = (): void => {};
  const cancelled = new Promise<{ kind: 'cancelled' }>(resolve => {
    if (cancellation === null) return;
    const onCancel = (): void => { abandon.abort(); resolve({ kind: 'cancelled' }); };
    cancellation.addEventListener('abort', onCancel, { once: true });
    removeCancel = () => cancellation.removeEventListener('abort', onCancel);
  });
  const now = run.now ?? (() => performance.now());
  const started = now();
  run.activity?.reset(now, abandon.signal);
  let future: Promise<T>;
  try { future = run.start(abandon.signal); } catch (error) { future = Promise.reject(error); }
  try {
    const outcome = await Promise.race([waitLlmStreamWithIdleTimeout(future,
      () => run.activity?.phase === 'first-token' ? run.firstTokenLimitMs ?? run.idleLimitMs : run.idleLimitMs,
      run.totalLimitMs, run.cancelOnIdle,
      run.activity?.idleElapsedMs ?? run.idleElapsed ?? (() => now() - started), now, abandon), cancelled]);
    if (outcome.kind === 'completed') return outcome;
    abandon.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const drained = await Promise.race([
      Promise.all([future.then(() => undefined, () => undefined), upstream]).then(() => true),
      new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), STREAM_CANCEL_DRAIN_MS);
        unrefTimer(timer);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (!drained) watchdogLogger.warn('[ChatV2::pipeline] LLM stream cancellation did not finish before the drain deadline');
    if (outcome.kind === 'cancelled') return outcome;
    return {
      ...outcome,
      ...(outcome.kind === 'idleTimeout' && run.activity ? { phase: run.activity.phase } : {}),
      ...(!drained ? { providerDrained: false as const } : {}),
    };
  } finally {
    removeCancel();
  }
}

/** Sink of an abandoned provider call: forwards nothing once `abandoned` aborts (Rust's dropped future is silent). */
export function sinkUntilAbandoned(sink: StreamEventSink, abandoned: AbortSignal): StreamEventSink {
  return { emit: (channel, payload) => { if (!abandoned.aborted) sink.emit(channel, payload); } };
}

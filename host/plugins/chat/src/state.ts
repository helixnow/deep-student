import { JobRegistry } from './job-registry.ts';
import type { KillSwitchStatus } from '../api.ts';
import type { ChatLogger } from './logger.ts';

export const KILL_SWITCH_BLOCKED_MESSAGE = 'AgentKillSwitch tripped: all agent activity is stopped. Call chat_v2_resume_agents to resume.';
export const KILL_SWITCH_STATE_UNAVAILABLE_MESSAGE = 'AgentKillSwitch gate: ChatV2State is unavailable, admission denied (fail-closed).';
export const KILL_SWITCH_CHANGED_EVENT = 'chat_v2://kill_switch_changed';

export class AgentKillSwitch {
  private _tripped = false;
  private _trippedAtMs: number | null = null;
  private _reason: string | null = null;
  isTripped(): boolean { return this._tripped; }
  trip(reason: string): boolean {
    const wasClear = !this._tripped;
    this._tripped = true;
    if (this._trippedAtMs === null || wasClear) this._trippedAtMs = Math.max(0, Date.now());
    if (wasClear || this._reason === null) this._reason = reason;
    return wasClear;
  }
  reset(): void { this._tripped = false; this._trippedAtMs = null; this._reason = null; }
  ensureAllowed(): void {
    if (this._tripped) throw new Error(KILL_SWITCH_BLOCKED_MESSAGE);
  }
  /** L06 supplies its scheduler state; reset never changes that independent state. */
  statusSnapshot(automationsPaused: boolean): KillSwitchStatus {
    return { tripped: this._tripped, killSwitchTripped: this._tripped,
      trippedAtMs: this._trippedAtMs, reason: this._reason, automationsPaused };
  }
}

export interface StreamRegistration {
  readonly token: AbortController;
  readonly generation: bigint;
  readonly continuation?: { streamRequestId?: string; messageId: string; variantId?: string };
}

/**
 * The stream token can disappear before cancellation is persisted. Hold admission
 * from before the semaphore wait until the worker has settled both databases.
 */
class WorkspaceWorkers {
  private readonly children = new Map<string | undefined, { count: number; done: AbortController }>();
  private paused = false;
  private drained?: () => void;

  get isPaused(): boolean { return this.paused; }

  assertAvailable(): void {
    if (this.paused) throw new Error('Workspace worker admission is paused for maintenance');
  }

  assertIdle(): void {
    if (this.children.size > 0) throw new Error('Workspace workers are still running. Retry maintenance after they finish.');
  }

  hasChildren(parent: string): boolean { return this.children.has(parent); }

  /** Includes queued workers and the final delivery of their results to the parent's inbox. */
  async waitForChildren(parent: string, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const batch = this.children.get(parent);
      if (!batch) return;
      const done = AbortSignal.any([signal, batch.done.signal]);
      await new Promise<void>(resolve => done.addEventListener('abort', () => resolve(), { once: true }));
    }
  }

  acquire(parent?: string): () => void {
    this.assertAvailable();
    const batch = this.children.get(parent) ?? { count: 0, done: new AbortController() };
    this.children.set(parent, batch);
    batch.count++;
    return () => {
      if (--batch.count === 0) {
        this.children.delete(parent);
        batch.done.abort();
      }
      if (!this.children.size) this.drained?.();
    };
  }

  async enterMaintenance(deadline = Date.now() + 30_000): Promise<void> {
    this.paused = true;
    if (!this.children.size) return;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out draining workspace workers for maintenance')),
          Math.max(0, deadline - Date.now()));
        this.drained = () => { clearTimeout(timer); resolve(); };
      });
    } catch (error) {
      this.paused = false;
      throw error;
    } finally {
      this.drained = undefined;
    }
  }

  exitMaintenance(): void { this.paused = false; }
}

/** Rust state.rs: each mutation runs synchronously, matching the Mutex critical section. */
export class ChatV2State {
  readonly killSwitch = new AgentKillSwitch();
  readonly workspaceWorkers = new WorkspaceWorkers();
  readonly jobs = new JobRegistry();
  private _active = new Map<string, StreamRegistration & { release?: AbortController; goalOwner?: boolean }>();
  private readonly interruptions = new Set<(id?: string) => void>();
  private _nextGeneration = 1n;
  private _tasks = new Set<Promise<unknown>>();
  private _closed = false;
  private _drainListeners = new Set<() => void>();

  private readonly log: ChatLogger | null;

  constructor(log: ChatLogger | null = null) {
    this.log = log;
  }

  private allocateGeneration(): bigint {
    const current = this._nextGeneration;
    this._nextGeneration = BigInt.asUintN(64, current + 1n);
    return current;
  }
  spawnTracked<T>(future: Promise<T>): Promise<T> {
    const tracked = future.finally(() => {
      this._tasks.delete(tracked);
      this.notifyDrained();
    });
    this._tasks.add(tracked);
    return tracked;
  }
  trackedTaskCount(): number { return this._tasks.size; }
  closeTaskTracker(): void { this._closed = true; this.notifyDrained(); }
  private notifyDrained(): void {
    if (this._closed && this._tasks.size === 0) for (const listener of [...this._drainListeners]) listener();
  }
  async shutdownTasks(timeoutMs: number): Promise<boolean> {
    this.closeTaskTracker();
    if (this._tasks.size === 0) return true;
    return new Promise(resolve => {
      const finish = () => { clearTimeout(timer); this._drainListeners.delete(finish); resolve(true); };
      const timer = setTimeout(() => { this._drainListeners.delete(finish); resolve(false); }, timeoutMs);
      this._drainListeners.add(finish);
    });
  }
  // A competing stream can start and stop entirely between two admission checks.
  onStreamInterrupted(id: string, stop: () => void): () => void {
    const listener = (target?: string) => { if (target === undefined || target === id) stop(); };
    this.interruptions.add(listener);
    return () => { this.interruptions.delete(listener); };
  }
  private interrupt(id?: string): void {
    for (const listener of [...this.interruptions]) listener(id);
  }
  registerStream(id: string): AbortController {
    const token = new AbortController();
    if (this.killSwitch.isTripped()) { token.abort(); return token; }
    if (this._active.has(id)) this.log?.warn('[ChatV2::state] registerStream overwrote existing registration: ' + id);
    this.removeStream(id, false);
    this._active.set(id, { token, generation: this.allocateGeneration() });
    return token;
  }
  tryRegisterStream(id: string): AbortController | null { return this.tryRegisterStreamOwned(id)?.token ?? null; }
  tryRegisterStreamOwned(id: string, continuation?: StreamRegistration['continuation']): StreamRegistration | null {
    if (this.killSwitch.isTripped() || this.hasActiveStream(id)) return null;
    const registration = { token: new AbortController(), generation: this.allocateGeneration(), continuation };
    this._active.set(id, registration);
    return registration;
  }
  registerExistingToken(id: string, token: AbortController): void { this.registerExistingTokenOwned(id, token); }
  registerExistingTokenOwned(id: string, token: AbortController): StreamRegistration {
    if (this.killSwitch.isTripped()) { token.abort(); return { token, generation: 0n }; }
    const registration = { token, generation: this.allocateGeneration() };
    if (!token.signal.aborted) {
      this.removeStream(id, false);
      this._active.set(id, registration);
    }
    return registration;
  }
  streamRequestId(id: string, generation: number | null): string | undefined {
    const active = this._active.get(id);
    return active && Number(active.generation) === generation ? active.continuation?.streamRequestId : undefined;
  }
  activeStreamDetails(id: string) {
    if (!this.hasActiveStream(id)) return false;
    const { generation, continuation } = this._active.get(id)!;
    return {
      streamGeneration: Number(generation),
      ...(continuation && { messageId: continuation.messageId }),
      ...(continuation?.variantId && { variantId: continuation.variantId }),
    };
  }
  bindGoalStream(id: string): bigint | undefined {
    const active = this._active.get(id);
    if (active) active.goalOwner = true;
    return active?.generation;
  }
  // A stopped goal still owns its partial reply until the pipeline guard runs.
  // Other streams retain their immediate release semantics.
  goalStopPending(id: string, generation?: bigint): boolean {
    const active = this._active.get(id);
    return !!active?.goalOwner && active.token.signal.aborted && (generation === undefined || generation === active.generation);
  }
  waitForGoalStop(id: string): Promise<void> | undefined {
    if (!this.goalStopPending(id)) return;
    const current = this._active.get(id)!;
    const release = (current.release ??= new AbortController()).signal;
    return new Promise(resolve => release.addEventListener('abort', () => resolve(), { once: true }));
  }
  cancelStream(id: string, expected?: { streamRequestId?: string; streamGeneration?: number }): boolean {
    const active = this._active.get(id);
    if (!active || active.token.signal.aborted) return false;
    if (expected?.streamRequestId !== undefined && active.continuation?.streamRequestId !== expected.streamRequestId) return false;
    if (expected?.streamGeneration !== undefined && Number(active.generation) !== expected.streamGeneration) return false;
    // Notify existing waiters now. A later grant may outlive this stop.
    if (active.goalOwner) this.interrupt(id);
    else this.removeStream(id, false);
    active.token.abort();
    return true;
  }
  cancelAllStreams(): number {
    this.jobs.cancelAll();
    const active = [...this._active.values()];
    this._active.clear();
    this.interrupt();
    for (const stream of active) {
      stream.token.abort();
      stream.release?.abort('interrupted');
    }
    return active.length;
  }
  /** Capture this exact registration before yielding. Cancellation or a
   * replacement must never look like an ordinary release to its waiters. */
  currentStreamRelease(id: string): ((stop: AbortSignal) => Promise<boolean>) | undefined {
    const current = this._active.get(id);
    if (!current) return;
    const release = (current.release ??= new AbortController()).signal;
    // A grant made after cancellation waits only for the old guard to finish.
    const settling = this.goalStopPending(id);
    return async stop => {
      const wake = AbortSignal.any(settling ? [stop, release] : [stop, current.token.signal, release]);
      if (!wake.aborted) await new Promise<void>(resolve => wake.addEventListener('abort', () => resolve(), { once: true }));
      return !stop.aborted && (settling || !current.token.signal.aborted) && release.reason === 'released';
    };
  }
  removeStream(id: string, completed = true): void {
    const current = this._active.get(id);
    this._active.delete(id);
    if (!current) return;
    const interrupted = !completed || (current.token.signal.aborted && !current.goalOwner);
    if (interrupted) this.interrupt(id);
    current.release?.abort(interrupted ? 'interrupted' : 'released');
  }
  removeStreamIfGeneration(id: string, generation: bigint, completed = true): boolean {
    if (this._active.get(id)?.generation !== generation) return false;
    this.removeStream(id, completed);
    return true;
  }
  hasActiveStream(id: string): boolean {
    const active = this._active.get(id);
    if (active?.token.signal.aborted && !active.goalOwner) {
      this.removeStreamIfGeneration(id, active.generation);
      return false;
    }
    return active !== undefined;
  }
  registrationForToken(id: string, token: AbortController): StreamRegistration | null {
    const active = this._active.get(id);
    return active?.token === token && !token.signal.aborted ? active : null;
  }
  activeStreamCount(): number { return this._active.size; }
  registrationGeneration(id: string): bigint | null { return this._active.get(id)?.generation ?? null; }
}

/** Use in finally, or with Symbol.dispose, to reproduce Rust Drop during unwinding. */
export class StreamGuard {
  readonly generation: bigint;
  private readonly _state: ChatV2State;
  private readonly _sessionId: string;
  constructor(state: ChatV2State, sessionId: string, registration: StreamRegistration) {
    this._state = state; this._sessionId = sessionId; this.generation = registration.generation;
  }
  static fromRegisteredToken(state: ChatV2State, sessionId: string, token: AbortController): StreamGuard | null {
    const registration = state.registrationForToken(sessionId, token);
    return registration === null ? null : new StreamGuard(state, sessionId, registration);
  }
  dispose(completed = true): void { this._state.removeStreamIfGeneration(this._sessionId, this.generation, completed); }
  [Symbol.dispose](): void { this.dispose(); }
}

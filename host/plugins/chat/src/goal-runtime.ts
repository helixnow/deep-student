import type { WindowRef } from '../../../kernel/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { BackgroundTasks } from '../../../platform/diagnostics/api.ts';
import type { ChatV2Database, ChatV2EventEmitter, GoalRecord } from '../api.ts';
import { claimContinuation, getRuntimeGoal, isCurrentGoal, updateStatus, type BlockedReason, type RuntimeGoalRecord, type StoredGoal } from '../repository/goals.ts';
import { continuationSteering } from './goal-steering.ts';
import { ChatV2Error } from './error.ts';
import { buildGoalUpdatedPayload, type BackendEventsLike } from './events.ts';
import { errorText, type ChatLogger } from './logger.ts';
import { generateMessageId } from './message-values.ts';
import { runSendMessagePipelineOwned, type SendGoalRuntime, type SendPipelinePort, type BackendSendRequest } from './send-message.ts';
import type { ChatV2State, StreamRegistration } from './state.ts';

export interface GoalRuntimeDeps {
  state: ChatV2State;
  background: BackgroundTasks;
  pipeline(): SendPipelinePort | undefined;
  resolveWindow(): WindowRef | null | Promise<WindowRef | null>;
  events: BackendEventsLike;
  escapeObjective(text: string): string;
}

type GoalView = Pick<StoredGoal, 'sessionId' | 'goalId' | 'revision'>;
interface TurnGoals {
  usage: GoalView | null;
  seen: GoalView | null;
  pendingRead?: GoalView | null;
}

function matchesGoal(expected: RuntimeGoalRecord, actual: RuntimeGoalRecord | StoredGoal | null): boolean {
  return actual !== null && actual.sessionId === expected.sessionId && actual.goalId === expected.goalId
    && BigInt(actual.revision) === expected.revision && actual.status === expected.status;
}

interface Activation {
  goalId: string;
  revision: bigint;
  foreground?: bigint;
  explicitResume: boolean;
  stop: AbortController;
  scheduled: boolean;
  flight?: StreamRegistration;
}

export class GoalRuntime implements SendGoalRuntime {
  // Only the owned stream signal crosses the request clone boundary. Never accept
  // a claim callback or a continuation flag from a serialized request.
  private static readonly modelSteps = new WeakMap<AbortSignal, {
    enter(dispatch: boolean, turn?: ChatV2EventEmitter): void;
    current(tx?: SqlExecutor): boolean;
  }>();
  private static readonly continuations = new WeakMap<object, { goal: RuntimeGoalRecord; signal: AbortSignal; ownsStream(): boolean }>();
  // Tool cancellation signals may be scoped or replaced. The emitter belongs to
  // the turn whose prompt and goal tool results the model actually received.
  private static readonly observed = new WeakMap<object, TurnGoals>();
  private readonly armed = new Map<string, Activation>();

  private readonly database: ChatV2Database;
  private readonly log: ChatLogger;
  private readonly deps: GoalRuntimeDeps;
  constructor(database: ChatV2Database, log: ChatLogger, deps: GoalRuntimeDeps) {
    this.database = database; this.log = log; this.deps = deps;
  }

  static observeGoal(turn: ChatV2EventEmitter, goal: GoalView | null): void {
    const version = goal && { sessionId: goal.sessionId, goalId: goal.goalId, revision: goal.revision };
    GoalRuntime.observed.set(turn, { usage: version, seen: version });
  }

  static observedGoal(turn: ChatV2EventEmitter) { return GoalRuntime.observed.get(turn)?.seen; }

  // A read cannot authorize a sibling tool call from the same model response.
  static queueGoalRead(turn: ChatV2EventEmitter, goal: GoalView | null): void {
    if (GoalRuntime.continuations.has(turn)) return;
    const view = GoalRuntime.observed.get(turn) ?? { usage: null, seen: null };
    view.pendingRead = goal && { sessionId: goal.sessionId, goalId: goal.goalId, revision: goal.revision };
    GoalRuntime.observed.set(turn, view);
  }

  static usageGoal(turn: object) { return GoalRuntime.observed.get(turn)?.usage; }

  // A continuation stays bound to its originating activation, even when a tool
  // reads a newer goal. Only successful CAS writes by this turn advance it.
  static isContinuation(turn: object): boolean { return GoalRuntime.continuations.has(turn); }

  static acceptsGoal(turn: object, goal: StoredGoal | null): boolean {
    const owner = GoalRuntime.continuations.get(turn);
    return !owner || (owner.ownsStream() && matchesGoal(owner.goal, goal));
  }

  static recordGoalWrite(turn: object, updated: StoredGoal, runtime?: GoalRuntime): void {
    // Only the writer of the next revision may move the activation forward.
    // A newly read row (including goal_get) is never proof of ownership.
    const active = runtime?.armed.get(updated.sessionId);
    if (active?.goalId === updated.goalId && active.revision + 1n === BigInt(updated.revision)) active.revision++;
    const expected = GoalRuntime.continuations.get(turn)?.goal;
    if (expected && expected.sessionId === updated.sessionId && expected.goalId === updated.goalId
      && expected.revision + 1n === BigInt(updated.revision)) {
      expected.revision++;
      expected.status = updated.status;
    }
  }

  /** A user may stop a current reply and keep its partial text. A superseded
   * goal must never publish its reply, even from a queued checkpoint. */
  static replyCurrent(signal: AbortSignal | null | undefined, tx?: SqlExecutor): boolean {
    return !signal || (GoalRuntime.modelSteps.get(signal)?.current(tx) ?? true);
  }

  /** Revalidate before an upload or a tool round, without charging a continuation. */
  static checkModelDispatch(signal: AbortSignal | null, turn?: ChatV2EventEmitter): void {
    if (turn) signal = GoalRuntime.continuations.get(turn)?.signal ?? signal;
    if (signal?.aborted) throw new ChatV2Error('Cancelled');
    if (signal) GoalRuntime.modelSteps.get(signal)?.enter(false);
  }

  static enterModelStep(signal: AbortSignal | null, turn?: ChatV2EventEmitter): void {
    if (signal?.aborted) throw new ChatV2Error('Cancelled');
    if (signal) GoalRuntime.modelSteps.get(signal)?.enter(true, turn);
    const view = turn && GoalRuntime.observed.get(turn);
    if (view && view.pendingRead !== undefined) {
      view.seen = view.pendingRead;
      delete view.pendingRead;
    }
  }

  isArmed(sessionId: string, goalId: string, revision?: number): boolean {
    const active = this.armed.get(sessionId);
    return active?.goalId === goalId && !active.flight?.token.signal.aborted
      && (active.foreground === undefined || !this.deps.state.goalStopPending(sessionId, active.foreground))
      && (revision === undefined || active.revision === BigInt(revision));
  }

  /** A tool can create the first goal after admission. Only that foreground
   * stream may settle it, even if a later explicit resume uses the same ID. */
  bindForeground(goal: StoredGoal): void {
    const active = this.armed.get(goal.sessionId);
    if (active && this.isArmed(goal.sessionId, goal.goalId, goal.revision)) {
      active.foreground = this.deps.state.bindGoalStream(goal.sessionId);
    }
  }

  /** Creation, explicit resume and an admitted reply to waiting_user grant permission. */
  arm(goal: GoalRecord, source?: 'resume'): boolean {
    if (goal.status !== 'active' || goal.revision === undefined) return false;
    if (this.isArmed(goal.sessionId, goal.goalId, goal.revision)) {
      if (source === 'resume') this.armed.get(goal.sessionId)!.explicitResume = true;
      return false;
    }
    this.disarm(goal.sessionId);
    this.armed.set(goal.sessionId, { goalId: goal.goalId, revision: BigInt(goal.revision),
      explicitResume: source === 'resume',
      stop: new AbortController(), scheduled: false });
    return true;
  }

  disarm(sessionId: string): void {
    const activation = this.armed.get(sessionId);
    if (!activation) return;
    this.armed.delete(sessionId);
    activation.stop.abort();
  }

  dispose(): void {
    for (const id of this.armed.keys()) this.disarm(id);
  }

  spawnContinuation(_window: WindowRef, sessionId: string, generation?: bigint): void {
    const activation = this.armed.get(sessionId);
    if (!activation || activation.scheduled || (generation !== undefined && generation !== activation.foreground)) return;
    activation.scheduled = true;
    // Watch the gaps between admissions too. A stopped retry does not grant
    // permission to resume, even if it finished before the next check.
    const unwatch = this.deps.state.onStreamInterrupted(sessionId, () => {
      if (activation.explicitResume && !activation.flight && this.armed.get(sessionId) === activation) this.disarm(sessionId);
    });
    const task = this.deps.background.spawn(async shutdown => {
      const signal = AbortSignal.any([shutdown, activation.stop.signal]);
      try {
        await this.runContinuationLoop(sessionId, activation, signal);
      } catch (error) {
        this.log.warn(`[ChatV2::goal] continuation stopped: session=${sessionId}, error=${errorText(error)}`);
        if (!signal.aborted) this.disarm(sessionId);
      } finally {
        unwatch();
        activation.scheduled = false;
        if (shutdown.aborted && this.armed.get(sessionId) === activation) this.disarm(sessionId);
      }
    });
    if (task === null) { unwatch(); this.disarm(sessionId); }
  }

  cancelInFlight(sessionId: string): boolean {
    const flight = this.armed.get(sessionId)?.flight;
    return !!flight && this.cancelOwnedStream(sessionId, flight.token);
  }

  private cancelOwnedStream(sessionId: string, token: AbortController): boolean {
    const { state } = this.deps;
    return !!state.registrationForToken(sessionId, token) && state.cancelStream(sessionId);
  }

  settleActive(_window: WindowRef, sessionId: string, status: 'paused' | 'blocked', expected?: StoredGoal, generation?: bigint): void {
    const active = this.armed.get(sessionId);
    if (!active || (generation !== undefined && generation !== active.foreground)) return;
    if (generation === undefined && expected && !this.isArmed(sessionId, expected.goalId, expected.revision)) return;
    try {
      this.finish({ sessionId, goalId: active.goalId, revision: active.revision }, status);
    } catch (error) {
      this.log.warn(`[ChatV2::goal] settlement failed: session=${sessionId}, error=${errorText(error)}`);
    }
  }

  private finish(goal: Pick<RuntimeGoalRecord, 'sessionId' | 'goalId' | 'revision'>, status: 'paused' | 'blocked' | 'budget_limited', reason?: BlockedReason): void {
    const { sessionId, goalId, revision } = goal;
    const updated = updateStatus(this.database.getConn(), sessionId, goalId, status, revision,
      reason ?? (status === 'blocked' ? { code: 'turn_failed' } : undefined), 'active');
    if (!updated) {
      const active = this.armed.get(sessionId);
      if (active?.goalId === goalId && active.revision === revision) this.disarm(sessionId);
      return;
    }
    this.disarm(sessionId);
    try { this.deps.events.emit(`chat_v2_session_${sessionId}`, buildGoalUpdatedPayload(sessionId, updated)); }
    catch (error) { this.log.warn(`[ChatV2::goal] Failed to emit goal_updated event: session=${sessionId}, error=${errorText(error)}`); }
  }

  private async runContinuationLoop(sessionId: string, activation: Activation, signal: AbortSignal): Promise<void> {
    const { state } = this.deps;
    while (!signal.aborted) {
      // The foreground can release only its own slot. A retry may have taken
      // the next generation while we awaited children or the window.
      const wait = activation.explicitResume && state.currentStreamRelease(sessionId);
      if (wait && !await wait(signal)) {
        if (this.armed.get(sessionId) === activation) this.disarm(sessionId);
        return;
      }
      await new Promise<void>(resolve => setTimeout(resolve, 150));
      await state.workspaceWorkers.waitForChildren(sessionId, signal);
      if (signal.aborted || state.killSwitch.isTripped()) return;
      const window = await this.deps.resolveWindow();
      if (signal.aborted) return;
      if (window === null) {
        this.log.warn(`[ChatV2::goal] no window available; stop continuation: session=${sessionId}`);
        return;
      }
      const pipeline = this.deps.pipeline();
      if (!pipeline) return;
      if (state.workspaceWorkers.hasChildren(sessionId)) continue;
      const goal = getRuntimeGoal(this.database.getConn(), sessionId);
      if (!goal || goal.goalId !== activation.goalId || goal.status !== 'active' || goal.revision !== activation.revision) {
        this.log.debug(`[ChatV2::goal] goal not active (status=${goal?.status}); stop continuation: session=${sessionId}`);
        this.disarm(sessionId);
        return;
      }
      if (goal.continuationCount >= goal.maxContinuations) {
        this.finish(goal, 'budget_limited', { code: 'continuation_limit' });
        return;
      }
      if (goal.tokenBudget !== null && goal.tokensUsed >= goal.tokenBudget) {
        this.finish(goal, 'budget_limited', { code: 'token_budget' });
        return;
      }
      const request: BackendSendRequest = { sessionId,
        content: continuationSteering(goal, this.deps.escapeObjective),
        options: { skipUserMessageSave: true, schemaToolIds: ['goal_create', 'goal_update', 'goal_get'] },
        userMessageId: null, assistantMessageId: generateMessageId(), userContextRefs: null, pathMap: null, workspaceId: null };
      const registration = state.tryRegisterStreamOwned(sessionId);
      if (!registration) {
        if (activation.explicitResume && !state.killSwitch.isTripped() && state.hasActiveStream(sessionId)) continue;
        return;
      }
      state.bindGoalStream(sessionId);
      activation.flight = registration;
      const { token } = registration;
      const cancel = () => this.cancelOwnedStream(sessionId, token);
      signal.addEventListener('abort', cancel, { once: true });
      let entered = false;
      let claimFailed = false;
      let waitForChildren = false;
      const ownsStream = () => !signal.aborted && !state.killSwitch.isTripped()
        && this.armed.get(sessionId) === activation && !!state.registrationForToken(sessionId, token);
      const current = (tx?: SqlExecutor) => {
        if (claimFailed || this.armed.get(sessionId) !== activation) return false;
        try {
          const generation = state.registrationGeneration(sessionId);
          if ((generation === registration.generation || (token.signal.aborted && generation === null))
            && isCurrentGoal(tx ?? this.database.getConn(), goal)) return true;
        } catch (error) {
          this.log.warn(`[ChatV2::goal] could not verify reply owner: session=${sessionId}, error=${errorText(error)}`);
        }
        claimFailed = true;
        return false;
      };
      const enter = (dispatch: boolean, turn?: ChatV2EventEmitter) => {
        if (!entered && state.workspaceWorkers.hasChildren(sessionId)) {
          waitForChildren = true;
          throw new ChatV2Error('Cancelled');
        }
        try {
          if (claimFailed || !ownsStream()) throw new ChatV2Error('Cancelled');
          const conn = this.database.getConn();
          if (!dispatch || entered) {
            if (!current(conn) || !ownsStream()) throw new ChatV2Error('Cancelled');
            return;
          }
          // A cancellation during the first debit rolls back the transaction.
          conn.transaction(tx => {
            if (!claimContinuation(tx, goal) || !ownsStream()) throw new ChatV2Error('Cancelled');
          }, { behavior: 'immediate' });
        } catch (error) {
          claimFailed ||= !signal.aborted && !token.signal.aborted;
          if (claimFailed) this.log.warn(`[ChatV2::goal] continuation claim failed: session=${sessionId}, error=${errorText(error)}`);
          // A failed local claim is terminal, even when its message resembles a transport failure.
          throw new ChatV2Error('Cancelled');
        }
        entered = true;
        goal.revision++;
        activation.revision = goal.revision;
        if (turn) {
          GoalRuntime.continuations.set(turn, { goal, signal: token.signal, ownsStream });
          GoalRuntime.observeGoal(turn, { sessionId, goalId: goal.goalId, revision: Number(goal.revision) });
        }
      };
      GoalRuntime.modelSteps.set(token.signal, { current, enter });
      try {
        await runSendMessagePipelineOwned(pipeline, state, window, request, registration);
        if (token.signal.aborted) throw new ChatV2Error('Cancelled');
        if (!entered) return;
      } catch (error) {
        if (signal.aborted || state.hasActiveStream(sessionId)) return;
        if (waitForChildren && !token.signal.aborted) continue;
        if (claimFailed || goal.status !== 'active') {
          this.disarm(sessionId);
          return;
        }
        const cancelled = token.signal.aborted || (error instanceof ChatV2Error && error.kind === 'Cancelled');
        this.finish(goal, cancelled ? 'paused' : 'blocked');
        return;
      } finally {
        signal.removeEventListener('abort', cancel);
        // A late callback retaining this signal must not fall back to a foreground send.
        GoalRuntime.modelSteps.set(token.signal, { current: () => false, enter() { throw new ChatV2Error('Cancelled'); } });
        delete activation.flight;
      }
    }
  }
}

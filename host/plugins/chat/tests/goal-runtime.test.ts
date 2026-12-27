import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { createBackgroundTasks, type BackgroundTasks } from '../../../platform/diagnostics/api.ts';
import plugin from '../index.ts';
import { ChatV2Error, GoalRuntime, goalGetWithConn, goalInsertWithConn, goalUpdateStatusWithConn, type BackendSendRequest, type SendPipelinePort } from '../api.ts';
import { databaseFixture, vfsStub } from './database-fixture.ts';

describe('C04-03 goal runtime through the published chat service', () => {
  let f: ReturnType<typeof databaseFixture>;
  let host: Awaited<ReturnType<typeof createTestHost>>;
  let background: BackgroundTasks;
  const requests: BackendSendRequest[] = [];
  const window = { window: 'main', webview: 'main' };
  beforeEach(async () => {
    f = databaseFixture(); background = createBackgroundTasks(); requests.length = 0;
    host = await createTestHost({ plugins: [plugin], provide: { storage: f.storage, vfs: vfsStub } });
    goalInsertWithConn(f.db, { sessionId: 'sess_goal_runtime', goalId: 'goal_runtime', objective: '完成<高数>第3章习题 & 整理错题',
      status: 'active', tokenBudget: 100000, tokensUsed: 12345, timeUsedSeconds: 600, continuationCount: 2,
      createdAtMs: 0, updatedAtMs: 0 });
  });
  afterEach(async () => { await background.shutdown(); await host.dispose(); f.dispose(); });
  const session = 'sess_goal_runtime';
  async function drain() { await vi.waitFor(() => expect(background.size).toBe(0), { timeout: 5000 }); }
  function runtime(pipeline?: SendPipelinePort | null, arm = true) {
    const goals = host.ctx.chatSession.createGoalRuntime({ state: host.ctx.chatState, background,
      pipeline: () => pipeline === null ? undefined : pipeline ?? { async execute(_source, request, signal) {
        GoalRuntime.enterModelStep(signal);
        requests.push(request);
        expect(host.ctx.chatState.hasActiveStream(request.sessionId)).toBe(true);
        goalUpdateStatusWithConn(f.db, request.sessionId, 'goal_runtime', 'complete');
        return request.assistantMessageId!;
      } },
      resolveWindow: async () => window, events: host.ctx.backendEvents,
      // L05 owns XML escaping; only this not-yet-public provider boundary is replaced.
      escapeObjective: objective => {
        expect(objective).toBe('完成<高数>第3章习题 & 整理错题');
        return '完成&lt;高数&gt;第3章习题 &amp; 整理错题';
      },
    });
    if (arm) goals.arm(goalGetWithConn(f.db, session)!);
    return goals;
  }
  function goal() { return f.db.get<{ status: string; continuation_count: number }>('SELECT status, continuation_count FROM chat_v2_goals')!; }

  it('steering_contains_objective_budget_and_waiting_user through the actual continuation request', async () => {
    runtime().spawnContinuation(window, 'sess_goal_runtime'); await drain();
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.content).toContain('继续推进当前会话目标');
    expect(request.content).toContain('<objective>完成&lt;高数&gt;第3章习题 &amp; 整理错题</objective>');
    for (const text of ['已用 tokens：12345', '预算：100000', '剩余：87655', 'waiting_user',
      'goal_update(status="complete")', 'goal_update(status="blocked")', '不要仅因为预算将尽或准备停手就标记完成']) expect(request.content).toContain(text);
    expect(request.options).toMatchObject({ skipUserMessageSave: true, schemaToolIds: ['goal_create', 'goal_update', 'goal_get'], streamGeneration: 1n });
    expect(request.userMessageId).toBeNull(); expect(request.assistantMessageId).toMatch(/^msg_/);
    expect(goal()).toEqual({ status: 'complete', continuation_count: 3 });
    expect(host.ctx.chatState.hasActiveStream('sess_goal_runtime')).toBe(false);
  });
  it('steering_without_budget_shows_unlimited', async () => {
    f.db.run('UPDATE chat_v2_goals SET token_budget = NULL');
    runtime().spawnContinuation(window, 'sess_goal_runtime'); await drain();
    expect(requests[0]!.content).toContain('已用 tokens：12345；预算：不限');
    expect(requests[0]!.content).not.toContain('剩余：');
  });
  it('C04-03 budget checks retain a one-token margin above 2^53', async () => {
    f.db.run('UPDATE chat_v2_goals SET token_budget = ?, tokens_used = ?', [9007199254740993n, 9007199254740992n]);
    runtime().spawnContinuation(window, 'sess_goal_runtime'); await drain();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.content).toContain('已用 tokens：9007199254740992；预算：9007199254740993；剩余：1');
  });
  it('C04-03 continuation cap stops before registration and broadcasts the persisted status', async () => {
    f.db.run('UPDATE chat_v2_goals SET continuation_count = 20');
    runtime().spawnContinuation(window, 'sess_goal_runtime'); await drain();
    expect(requests).toHaveLength(0); expect(goal()).toEqual({ status: 'budget_limited', continuation_count: 20 });
    expect(host.ctx.chatState.activeStreamCount()).toBe(0);
    expect(host.events.at(-1)?.payload).toMatchObject({ eventType: 'goal_updated', goal: { status: 'budget_limited' } });
  });
  it.each(['busy', 'kill-switch', 'missing-pipeline'])('C04-03 %s leaves the active goal and count unchanged', async mode => {
    if (mode === 'busy') host.ctx.chatState.registerStream('sess_goal_runtime');
    if (mode === 'kill-switch') host.ctx.chatState.killSwitch.trip('stop');
    runtime(mode === 'missing-pipeline' ? null : undefined).spawnContinuation(window, 'sess_goal_runtime');
    await drain();
    expect(requests).toHaveLength(0); expect(goal()).toEqual({ status: 'active', continuation_count: 2 });
    expect(host.events).toHaveLength(0);
  });
  it.each(['IGNORE', "ABORT, 'claim failed'"])('C04-03 real claim failure %s releases its generation without execution', async failure => {
    f.db.exec(`CREATE TRIGGER reject_goal_claim BEFORE UPDATE OF continuation_count ON chat_v2_goals BEGIN SELECT RAISE(${failure}); END;`);
    runtime().spawnContinuation(window, 'sess_goal_runtime'); await drain();
    expect(requests).toHaveLength(0); expect(host.ctx.chatState.activeStreamCount()).toBe(0);
    expect(goal()).toEqual({ status: 'active', continuation_count: 2 });
  });
  it.each(['Cancelled', 'Llm'] as const)('C04-03 %s settles after runner cleanup', async kind => {
    const failure = kind === 'Cancelled' ? new ChatV2Error('Cancelled') : new ChatV2Error('Llm', 'failed');
    runtime({ async execute(_window, _request, signal) { GoalRuntime.enterModelStep(signal); throw failure; } }).spawnContinuation(window, 'sess_goal_runtime'); await drain();
    expect(host.ctx.chatState.activeStreamCount()).toBe(0);
    expect(goal()).toEqual({ status: kind === 'Cancelled' ? 'paused' : 'blocked', continuation_count: 3 });
  });
  it('C04-03 settlement touches only active goals and cancellation touches only in-flight continuations', () => {
    const goals = runtime();
    const user = host.ctx.chatState.registerStream('sess_goal_runtime');
    expect(goals.cancelInFlight('sess_goal_runtime')).toBe(false); expect(user.signal.aborted).toBe(false);
    goals.settleActive(window, 'sess_goal_runtime', 'paused');
    expect(goal().status).toBe('paused');
    goals.settleActive(window, 'sess_goal_runtime', 'blocked');
    expect(goal().status).toBe('paused');
  });

  it('leaves restored active goals disarmed until explicitly resumed', async () => {
    const restored = runtime(undefined, false);
    restored.spawnContinuation(window, session);
    restored.settleActive(window, session, 'blocked');
    expect(background.size).toBe(0);
    expect(goal()).toEqual({ status: 'active', continuation_count: 2 });
    restored.arm(goalGetWithConn(f.db, session)!);
    restored.spawnContinuation(window, session);
    restored.spawnContinuation(window, session);
    await drain();
    expect(requests).toHaveLength(1);
    expect(goal().continuation_count).toBe(3);
  });

  it('keeps a later explicit resume separate from the foreground generation that created the goal', async () => {
    const goals = runtime();
    const registration = host.ctx.chatState.tryRegisterStreamOwned(session)!;
    const before = goalGetWithConn(f.db, session)!;
    goals.bindForeground(before);
    f.db.run('UPDATE chat_v2_goals SET revision = revision + 1');
    const edited = goalGetWithConn(f.db, session)!;
    expect(goals.isArmed(session, edited.goalId, edited.revision)).toBe(false);
    expect(goals.arm(edited)).toBe(true);
    host.ctx.chatState.removeStream(session);
    goals.settleActive(window, session, 'blocked', undefined, registration.generation);
    goals.spawnContinuation(window, session, registration.generation);
    expect(background.size).toBe(0);
    expect(goalGetWithConn(f.db, session)).toEqual(edited);
    goals.spawnContinuation(window, session);
    await drain();
    expect(requests).toHaveLength(1);
    expect(goal()).toEqual({ status: 'complete', continuation_count: 3 });
  });

  it('charges once across model retries and tool rounds, precisely at model entry', async () => {
    const counts: number[] = [];
    runtime({ async execute(_window, request, signal) {
      counts.push(goal().continuation_count);
      for (let i = 0; i < 3; i++) {
        GoalRuntime.enterModelStep(signal);
        counts.push(goal().continuation_count);
      }
      return request.assistantMessageId!;
    } }).spawnContinuation(window, session);
    f.db.run('UPDATE chat_v2_goals SET max_continuations = 3');
    await drain();
    expect(counts).toEqual([2, 3, 3, 3]);
    expect(goalGetWithConn(f.db, session)).toMatchObject({ continuationCount: 3, revision: 2, status: 'budget_limited',
      blockedReasonJson: JSON.stringify({ code: 'continuation_limit' }) });
  });

  it.each(['before-upload', 'edit', 'replace', 'pause'])('rechecks continuation ownership on %s', async mode => {
    const sent: number[] = [];
    const allowed: number[] = [];
    const peer = f.storage.openFile(f.db.path, { profile: 'chat_v2', mustExist: true });
    let keptSignal: AbortSignal | undefined;
    try {
      runtime({ async execute(_window, request, signal) {
        keptSignal = signal;
        GoalRuntime.checkModelDispatch(signal);
        allowed.push(goal().continuation_count);
        if (mode !== 'before-upload') {
          GoalRuntime.enterModelStep(signal);
          sent.push(goal().continuation_count);
        }
        if (mode === 'replace') peer.run("UPDATE chat_v2_goals SET goal_id = 'replacement'");
        else if (mode === 'pause') peer.run("UPDATE chat_v2_goals SET status = 'paused'");
        else peer.run("UPDATE chat_v2_goals SET objective = 'updated', revision = revision + 1");
        try {
          GoalRuntime.checkModelDispatch(signal);
          allowed.push(goal().continuation_count);
        } finally {
          GoalRuntime.enterModelStep(signal);
          sent.push(goal().continuation_count);
        }
        return request.assistantMessageId!;
      } }).spawnContinuation(window, session);
      await drain();
      expect(allowed).toEqual([2]);
      expect(sent).toEqual(mode === 'before-upload' ? [] : [3]);
      expect(goalGetWithConn(peer, session)).toMatchObject({
        goalId: mode === 'replace' ? 'replacement' : 'goal_runtime', status: mode === 'pause' ? 'paused' : 'active',
        continuationCount: mode === 'before-upload' ? 2 : 3, revision: mode === 'edit' ? 2 : 1,
      });
      expect(() => GoalRuntime.enterModelStep(keptSignal!)).toThrow(ChatV2Error);
    } finally { f.storage.close(peer); }
  });

  it.each(['cancel', 'preflight', 'edit'])('does not spend a continuation on %s before dispatch', async mode => {
    const sent = vi.fn();
    const goals = runtime({ async execute(_window, request, signal) {
      if (mode === 'cancel') goals.cancelInFlight(session);
      if (mode === 'preflight') throw new Error('private details');
      if (mode === 'edit') f.db.run("UPDATE chat_v2_goals SET revision = revision + 1, objective = 'edited'");
      GoalRuntime.enterModelStep(signal);
      sent();
      return request.assistantMessageId!;
    } });
    goals.spawnContinuation(window, session);
    await drain();
    expect(sent).not.toHaveBeenCalled();
    expect(host.ctx.chatState.activeStreamCount()).toBe(0);
    expect(goal()).toEqual({ status: mode === 'cancel' ? 'paused' : mode === 'edit' ? 'active' : 'blocked', continuation_count: 2 });
    if (mode === 'preflight') expect(goalGetWithConn(f.db, session)?.blockedReasonJson).toBe('{"code":"turn_failed"}');
  });

  it('rolls back the debit if cancellation races with the SQLite claim', async () => {
    const original = f.db.transaction.bind(f.db);
    const sent = vi.fn();
    const goals = runtime({ async execute(_window, request, signal) {
      vi.spyOn(f.db, 'transaction').mockImplementationOnce(operation => original(tx => {
        const run = tx.run.bind(tx);
        vi.spyOn(tx, 'run').mockImplementationOnce((sql, params) => {
          const result = run(sql, params);
          goals.cancelInFlight(session);
          return result;
        });
        return operation(tx);
      }));
      GoalRuntime.enterModelStep(signal);
      sent();
      return request.assistantMessageId!;
    } });
    goals.spawnContinuation(window, session);
    await drain();
    expect(sent).not.toHaveBeenCalled();
    expect(goal()).toEqual({ status: 'paused', continuation_count: 2 });
  });

  it('ignores stale failure settlement and never cancels a replacement stream', async () => {
    const goals = runtime({ async execute(_window, _request, signal) {
      GoalRuntime.enterModelStep(signal);
      f.db.run("UPDATE chat_v2_goals SET revision = revision + 1, objective = 'new objective'");
      const replacement = host.ctx.chatState.registerStream(session);
      expect(goals.cancelInFlight(session)).toBe(false);
      expect(replacement.signal.aborted).toBe(false);
      host.ctx.chatState.removeStream(session);
      throw new Error('late failure');
    } });
    goals.spawnContinuation(window, session);
    await drain();
    expect(goal()).toEqual({ status: 'active', continuation_count: 3 });
    expect(host.events).toHaveLength(0);
  });

  it('waits for all children of the parent, without holding a stream or waiting for unrelated workers', async () => {
    const workers = host.ctx.chatState.workspaceWorkers;
    const done1 = workers.acquire(session), done2 = workers.acquire(session), unrelated = workers.acquire('other');
    const waiting = vi.spyOn(workers, 'waitForChildren');
    runtime().spawnContinuation(window, session);
    await vi.waitFor(() => expect(waiting).toHaveBeenCalled());
    done1();
    expect(host.ctx.chatState.activeStreamCount()).toBe(0);
    expect(goal().continuation_count).toBe(2);
    expect(requests).toHaveLength(0);
    done2();
    await drain();
    unrelated();
    expect(requests).toHaveLength(1);
  });

  it('defers a child admitted during preflight and rechecks the goal after delivery', async () => {
    const workers = host.ctx.chatState.workspaceWorkers;
    let release: (() => void) | undefined;
    let attempts = 0;
    runtime({ async execute(_window, request, signal) {
      if (++attempts === 1) release = workers.acquire(session);
      GoalRuntime.enterModelStep(signal);
      requests.push(request);
      goalUpdateStatusWithConn(f.db, session, 'goal_runtime', 'complete');
      return request.assistantMessageId!;
    } }).spawnContinuation(window, session);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(goal().continuation_count).toBe(2);
    expect(host.ctx.chatState.activeStreamCount()).toBe(0);
    release!();
    await drain();
    expect(attempts).toBe(2);
    expect(requests).toHaveLength(1);
    expect(goal()).toEqual({ status: 'complete', continuation_count: 3 });
  });

  it.each(['shutdown', 'dispose'])('releases a child wait on %s without spending or mutating the goal', async mode => {
    const workers = host.ctx.chatState.workspaceWorkers;
    const release = workers.acquire(session);
    const waiting = vi.spyOn(workers, 'waitForChildren');
    const goals = runtime();
    goals.spawnContinuation(window, session);
    await vi.waitFor(() => expect(waiting).toHaveBeenCalled());
    if (mode === 'dispose') goals.dispose();
    else await background.shutdown();
    await drain();
    expect(goals.isArmed(session, 'goal_runtime')).toBe(false);
    expect(background.size).toBe(0);
    release();
    expect(requests).toHaveLength(0);
    expect(goal()).toEqual({ status: 'active', continuation_count: 2 });
  });
});

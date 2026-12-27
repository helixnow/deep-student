import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { databaseFixture } from './database-fixture.ts';
import type { GoalRecord } from '../api.ts';
import * as goals from '../repository/goals.ts';

function sample(sessionId: string, goalId: string): GoalRecord {
  return { sessionId, goalId, objective: '学完线性代数第 3 章', status: 'active', tokenBudget: 100_000,
    tokensUsed: 0, timeUsedSeconds: 0, continuationCount: 0, createdAtMs: 1000, updatedAtMs: 1000 };
}

describe('chat_v2/repo.rs goal_tests', () => {
  let f: ReturnType<typeof databaseFixture>;
  beforeEach(() => { f = databaseFixture(); });
  afterEach(() => f.dispose());
  it('goal_crud_roundtrip', () => {
    const record = sample('sess_goal_1', 'goal_aaa');
    const saved = goals.insertGoal(f.db, record);
    expect(goals.getGoal(f.db, record.sessionId)).toEqual({ ...record, revision: 0, maxContinuations: 20, blockedReasonJson: null });
    expect(goals.getGoal(f.db, 'sess_missing')).toBeNull();
    const updated = goals.updateObjective(f.db, saved, '学完线性代数第 4 章', null)!;
    expect(updated.objective).toBe('学完线性代数第 4 章');
    expect(updated.tokenBudget).toBeNull();
    expect(updated.status).toBe('active');
    expect(updated.updatedAtMs).toBeGreaterThanOrEqual(record.updatedAtMs);
    const complete = goals.updateStatus(f.db, record.sessionId, record.goalId, 'complete', updated.revision)!;
    expect(complete.status).toBe('complete');
    expect(goals.deleteGoal(f.db, complete)).toBe(true);
    expect(goals.getGoal(f.db, record.sessionId)).toBeNull();
    expect(goals.deleteGoal(f.db, complete)).toBe(false);
  });
  it('goal_update_status_optimistic_concurrency', () => {
    goals.insertGoal(f.db, sample('sess_occ', 'goal_real'));
    expect(goals.updateStatus(f.db, 'sess_occ', 'goal_stale', 'paused')).toBeNull();
    expect(goals.getGoal(f.db, 'sess_occ')!.status).toBe('active');
    expect(goals.updateStatus(f.db, 'sess_missing', 'goal_real', 'paused')).toBeNull();
  });
  it('goal_add_usage_accumulates', () => {
    goals.insertGoal(f.db, sample('sess_usage', 'goal_u1'));
    goals.addUsage(f.db, 'sess_usage', 'goal_u1', 100, 5);
    goals.addUsage(f.db, 'sess_usage', 'goal_u1', 50, 7);
    expect(goals.getGoal(f.db, 'sess_usage')).toMatchObject({ tokensUsed: 150, timeUsedSeconds: 12 });
    goals.addUsage(f.db, 'sess_usage', 'goal_stale', 999, 999);
    expect(goals.getGoal(f.db, 'sess_usage')).toMatchObject({ tokensUsed: 150, timeUsedSeconds: 12 });
  });
  it('goal_claim_continuation_counts', () => {
    const goal = goals.insertGoal(f.db, sample('sess_cont', 'goal_c1'));
    expect(goals.claimContinuation(f.db, goal)).toBe(true);
    expect(goals.claimContinuation(f.db, goal)).toBe(false);
    const next = goals.getGoal(f.db, goal.sessionId)!;
    expect(goals.claimContinuation(f.db, { ...next, goalId: 'stale' })).toBe(false);
    expect(goals.claimContinuation(f.db, next)).toBe(true);
    expect(goals.getGoal(f.db, 'sess_cont')).toMatchObject({ continuationCount: 2, revision: 2 });
  });
  it('goal_claim_continuation_rejects_stale_or_exhausted_goal', () => {
    const goal = goals.insertGoal(f.db, { ...sample('sess_claim', 'goal_p1'), maxContinuations: 1 });
    const paused = goals.updateStatus(f.db, goal.sessionId, goal.goalId, 'paused', goal.revision)!;
    expect(goals.claimContinuation(f.db, paused)).toBe(false);
    expect(goals.getGoal(f.db, 'sess_claim')!.continuationCount).toBe(0);
    const active = goals.updateStatus(f.db, goal.sessionId, goal.goalId, 'active', paused.revision)!;
    expect(goals.claimContinuation(f.db, active)).toBe(true);
    const last = goals.getGoal(f.db, goal.sessionId)!;
    expect(goals.claimContinuation(f.db, last)).toBe(false);
    const raised = goals.updateObjective(f.db, last, goal.objective, goal.tokenBudget, 20)!;
    const exhausted = goals.addUsage(f.db, goal.sessionId, goal.goalId, 100_000, 0, raised.revision)!;
    expect(goals.claimContinuation(f.db, exhausted)).toBe(false);
    goals.deleteGoal(f.db, exhausted);
    expect(goals.claimContinuation(f.db, exhausted)).toBe(false);
  });
  it('rejects stale writes after a second connection edits the same goal', () => {
    const goal = goals.insertGoal(f.db, sample('sess_stale', 'goal_a'));
    const writer = f.storage.openFile(f.db.path, { profile: 'chat_v2', mustExist: true });
    try {
      const edited = goals.updateObjective(writer, goal, '新目标', 10, 2)!;
      expect(goals.updateStatus(f.db, goal.sessionId, goal.goalId, 'blocked', goal.revision)).toBeNull();
      expect(goals.updateObjective(f.db, goal, 'lost', null)).toBeNull();
      expect(goals.addUsage(f.db, goal.sessionId, goal.goalId, 1, 1, goal.revision)).toBeNull();
      expect(goals.claimContinuation(f.db, goal)).toBe(false);
      expect(goals.deleteGoal(f.db, goal)).toBe(false);
      expect(goals.getGoal(f.db, goal.sessionId)).toEqual(edited);
      const complete = goals.updateStatus(writer, goal.sessionId, goal.goalId, 'complete', edited.revision)!;
      const next = sample(goal.sessionId, 'goal_b');
      expect(() => goals.insertGoal(f.db, next, edited)).toThrow(/concurrently/);
      expect(goals.insertGoal(f.db, next, complete)).toMatchObject({ goalId: 'goal_b', revision: 3 });
      expect(goals.deleteGoal(writer, complete)).toBe(false);
    } finally { f.storage.close(writer); }
  });
  it('goal_status_check_constraint_enforced', () => {
    expect(() => goals.insertGoal(f.db, { ...sample('sess_bad', 'goal_bad'), status: 'flying' })).toThrow();
  });
  it('goal_record_serializes_camel_case', () => {
    const value = JSON.parse(JSON.stringify(sample('sess_ser', 'goal_ser')));
    for (const key of ['sessionId', 'goalId', 'objective', 'status', 'tokenBudget', 'tokensUsed', 'timeUsedSeconds', 'continuationCount', 'createdAtMs', 'updatedAtMs']) {
      expect(value).toHaveProperty(key);
    }
    expect(value).not.toHaveProperty('session_id');
  });
});

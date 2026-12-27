import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { rustTrim } from '../../../platform/util/index.ts';
import { ChatV2Error } from './error.ts';
import { ensureSessionWritable } from './handlers.ts';
import { deleteGoal, getGoal, MAX_CONTINUATIONS, updateObjective, updateStatus, type StoredGoal } from '../repository/goals.ts';

interface GoalExpectation { expectedRevision?: number; expectedGoalId?: string }

function conflict(): never {
  throw new ChatV2Error('Validation', 'goal was modified concurrently; please retry');
}

function current(db: DatabaseHandle, sessionId: string, expected: GoalExpectation) {
  ensureSessionWritable(db, sessionId);
  const goal = getGoal(db, sessionId);
  if ((expected.expectedRevision != null && expected.expectedRevision !== goal?.revision)
    || (expected.expectedGoalId != null && expected.expectedGoalId !== goal?.goalId)) conflict();
  return goal;
}

export function editGoal(db: DatabaseHandle, id: string, objective: string, tokenBudget: number | null,
  options: GoalExpectation & { maxContinuations?: number } = {}) {
  const existing = current(db, id, options);
  objective = rustTrim(objective);
  if (!objective) throw new ChatV2Error('Validation', 'objective 不能为空');
  if (tokenBudget !== null && (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0)) {
    throw new ChatV2Error('Validation', 'token_budget 必须是正整数');
  }
  const max = options.maxContinuations ?? undefined;
  if (max !== undefined && (!Number.isInteger(max) || max < 0 || max > MAX_CONTINUATIONS)) {
    throw new ChatV2Error('Validation', `max_continuations 必须是 0 到 ${MAX_CONTINUATIONS} 之间的整数`);
  }
  if (!existing) throw new ChatV2Error('Validation', 'cannot edit goal because this session has no goal');
  if (existing.status === 'complete') throw new ChatV2Error('Validation', 'cannot edit a completed goal; clear it first and create a new one');
  return updateObjective(db, existing, objective, tokenBudget, max) ?? conflict();
}

export interface GoalTransition { goal: StoredGoal; changed: boolean }

function transition(db: DatabaseHandle, id: string, action: 'pause' | 'resume', expected: GoalExpectation): GoalTransition {
  const goal = current(db, id, expected);
  if (!goal) throw new ChatV2Error('Validation', `cannot ${action} goal because this session has no goal`);
  const from = action === 'pause' ? ['active', 'waiting_user'] : ['paused', 'blocked', 'budget_limited', 'usage_limited'];
  if (!from.includes(goal.status)) return { goal, changed: false };
  const updated = updateStatus(db, id, goal.goalId, action === 'pause' ? 'paused' : 'active', goal.revision);
  return { goal: updated ?? conflict(), changed: true };
}

export function pauseGoal(db: DatabaseHandle, sessionId: string, expected: GoalExpectation = {}): GoalTransition {
  return transition(db, sessionId, 'pause', expected);
}

export function resumeGoal(db: DatabaseHandle, sessionId: string, expected: GoalExpectation = {}): GoalTransition {
  return transition(db, sessionId, 'resume', expected);
}

export function clearGoal(db: DatabaseHandle, sessionId: string, expected: GoalExpectation = {}): void {
  const goal = current(db, sessionId, expected);
  if (goal && !deleteGoal(db, goal)) conflict();
}

import { defineQuery, type SqlExecutor } from '../../../platform/storage/api.ts';
import type { GoalRecord } from '../api.ts';
import { ChatV2Error } from '../src/error.ts';
import { databaseOperation } from './errors.ts';

export const MAX_CONTINUATIONS = 20;
export type BlockedReason =
  | { code: 'model_blocked'; message?: string }
  | { code: 'turn_failed' | 'continuation_limit' | 'token_budget' };
export type StoredGoal = GoalRecord & {
  revision: number; maxContinuations: number; blockedReasonJson: string | null;
};
type GoalVersion = Pick<StoredGoal, 'sessionId' | 'goalId'> & { revision: number | bigint };

const columns = `session_id AS sessionId, goal_id AS goalId, objective, status, token_budget AS tokenBudget,
  tokens_used AS tokensUsed, time_used_seconds AS timeUsedSeconds, continuation_count AS continuationCount,
  created_at_ms AS createdAtMs, updated_at_ms AS updatedAtMs, revision, max_continuations AS maxContinuations,
  blocked_reason_json AS blockedReasonJson`;
const select = `SELECT ${columns} FROM chat_v2_goals WHERE session_id = ?1`;
const versionMatch = 'session_id = ?1 AND goal_id = ?2 AND revision = ?3';

export function getGoal(db: SqlExecutor, id: string): StoredGoal | null {
  return databaseOperation(() => db.get<StoredGoal>(select, [id]) ?? null);
}

/** Runtime budget arithmetic must not first round SQLite i64 through a JS number. */
export type RuntimeGoalRecord = {
  [K in keyof StoredGoal]: StoredGoal[K] extends number ? bigint : StoredGoal[K] extends number | null ? bigint | null : StoredGoal[K];
};
const runtimeGoal = defineQuery<[string], RuntimeGoalRecord>(select, { options: { safeIntegers: true } });
export function getRuntimeGoal(db: SqlExecutor, id: string): RuntimeGoalRecord | null {
  return databaseOperation(() => db.get(runtimeGoal, [id]) ?? null);
}

export function insertGoal(db: SqlExecutor, r: GoalRecord & { maxContinuations?: number },
  replace?: GoalVersion): StoredGoal {
  return databaseOperation(() => {
    const values = [r.sessionId, r.goalId, r.objective, r.status, r.tokenBudget, r.tokensUsed, r.timeUsedSeconds,
      r.continuationCount, r.createdAtMs, r.updatedAtMs, r.maxContinuations ?? MAX_CONTINUATIONS];
    const inserted = replace
      ? db.get<StoredGoal>(`UPDATE chat_v2_goals SET goal_id = ?2, objective = ?3, status = ?4, token_budget = ?5,
          tokens_used = ?6, time_used_seconds = ?7, continuation_count = ?8, created_at_ms = ?9, updated_at_ms = ?10,
          max_continuations = ?11, blocked_reason_json = NULL, revision = revision + 1
          WHERE session_id = ?1 AND status = 'complete' AND goal_id = ?12 AND revision = ?13 RETURNING ${columns}`,
        [...values, replace.goalId, replace.revision])
      : db.get<StoredGoal>(`INSERT INTO chat_v2_goals (session_id, goal_id, objective, status, token_budget,
          tokens_used, time_used_seconds, continuation_count, created_at_ms, updated_at_ms, max_continuations)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
          ON CONFLICT(session_id) DO NOTHING RETURNING ${columns}`, values);
    if (!inserted) throw new ChatV2Error('Validation', 'goal was modified concurrently; please retry');
    return inserted;
  });
}

/** Legacy callers may omit the revision. Read it once and still guard the write. */
export function updateStatus(db: SqlExecutor, id: string, goalId: string, status: string,
  revision: number | bigint = getGoal(db, id)?.revision ?? -1, reason?: BlockedReason, expectedStatus?: string): StoredGoal | null {
  const blocked = reason ?? (status === 'blocked' ? { code: 'model_blocked' } : null);
  return databaseOperation(() => db.get<StoredGoal>(`UPDATE chat_v2_goals SET status = ?4,
    blocked_reason_json = ?5, updated_at_ms = ?6, revision = revision + 1
    WHERE ${versionMatch} AND (?7 IS NULL OR status = ?7) RETURNING ${columns}`,
  [id, goalId, revision, status, blocked ? JSON.stringify(blocked) : null, Date.now(), expectedStatus ?? null]) ?? null);
}

export function updateObjective(db: SqlExecutor, goal: GoalVersion, objective: string, budget: number | null,
  maxContinuations?: number): StoredGoal | null {
  return databaseOperation(() => db.get<StoredGoal>(`UPDATE chat_v2_goals SET objective = ?4, token_budget = ?5,
    max_continuations = COALESCE(?6, max_continuations), updated_at_ms = ?7, revision = revision + 1
    WHERE ${versionMatch} AND status != 'complete' RETURNING ${columns}`,
  [goal.sessionId, goal.goalId, goal.revision, objective, budget, maxContinuations ?? null, Date.now()]) ?? null);
}

export function addUsage(db: SqlExecutor, id: string, goalId: string, tokens: number, seconds: number,
  revision: number = getGoal(db, id)?.revision ?? -1, expectedStatus?: string): StoredGoal | null {
  return databaseOperation(() => db.get<StoredGoal>(`UPDATE chat_v2_goals SET tokens_used = tokens_used + ?4,
    time_used_seconds = time_used_seconds + ?5, updated_at_ms = ?6, revision = revision + 1
    WHERE ${versionMatch} AND (?7 IS NULL OR status = ?7) RETURNING ${columns}`,
  [id, goalId, revision, tokens, seconds, Date.now(), expectedStatus ?? null]) ?? null);
}

/** Avoid fetching the full objective on every streamed text delta. */
export function isCurrentGoal(db: SqlExecutor, goal: RuntimeGoalRecord): boolean {
  return databaseOperation(() => !!db.pluck(`SELECT 1 FROM chat_v2_goals WHERE ${versionMatch} AND status = ?4`,
    [goal.sessionId, goal.goalId, goal.revision, goal.status]));
}

export function claimContinuation(db: SqlExecutor, goal: GoalVersion): boolean {
  return databaseOperation(() => db.run(`UPDATE chat_v2_goals SET continuation_count = continuation_count + 1,
    updated_at_ms = ?4, revision = revision + 1 WHERE ${versionMatch} AND status = 'active'
    AND continuation_count < max_continuations AND (token_budget IS NULL OR tokens_used < token_budget)`,
  [goal.sessionId, goal.goalId, goal.revision, Date.now()]).changes === 1);
}

export function deleteGoal(db: SqlExecutor, goal: GoalVersion): boolean {
  return databaseOperation(() => db.run(`DELETE FROM chat_v2_goals WHERE ${versionMatch}`,
    [goal.sessionId, goal.goalId, goal.revision]).changes === 1);
}

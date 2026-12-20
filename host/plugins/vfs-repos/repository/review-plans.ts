/** Port of dstu-vfs review_plan_repo.rs. All functions take the caller's connection. */
import { logWarn } from './logger.ts';
import { nanoid } from 'nanoid';
import type { Row, SqlExecutor, SqlValue } from '../../../platform/storage/api.ts';
import {
  VfsRepositoryError,
  type CalendarHeatmapData,
  type CreateReviewPlanParams,
  type DueReviewsFilter,
  type DueReviewsResult,
  type RecordReviewHistoryParams,
  type ReviewHistory,
  type ReviewPlan,
  type ReviewPlanFsrsState,
  type ReviewPlanRepository,
  type ReviewPlanStatus,
  type ReviewStats,
  type UpdateReviewPlanParams,
} from '../api.ts';
import { databaseResult } from './errors.ts';
import { resolvePersistedIdAlias, tableExists } from './id-alias.ts';
import { utcNow } from './timestamps.ts';

const DEFAULT_EASE_FACTOR = 2.5;
const PLAN_COLUMNS = `id, question_id, exam_id, ease_factor, interval_days, repetitions,
  next_review_date, last_review_date, status, total_reviews, total_correct,
  consecutive_failures, is_difficult, created_at, updated_at`;
const CURRENT_FSRS = 'fsrs_plan_revision = updated_at';
const HAS_TIMED_DUE = `(${CURRENT_FSRS} AND fsrs_phase IN ('learning', 'relearning') AND fsrs_due_at IS NOT NULL)`;

function todayLocal(now: Date = new Date()): string {
  return `${String(now.getFullYear()).padStart(4, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function endOfLocalDay(date: string): number | null {
  const start = new Date(`${date}T00:00:00`);
  if (!Number.isFinite(start.getTime()) || todayLocal(start) !== date) return null;
  // Set the next day's midnight directly. The current day's midnight may
  // have been shifted to 01:00 by a daylight-saving transition.
  return start.setHours(24, 0, 0, 0) - 1;
}

function notFound(resourceType: string, id: string): VfsRepositoryError {
  return new VfsRepositoryError('VFS_NOT_FOUND', `${resourceType} not found: ${id}`, { resourceType, id });
}
function alreadyExists(resourceType: string, id: string): VfsRepositoryError {
  return new VfsRepositoryError('VFS_ALREADY_EXISTS', `${resourceType} already exists: ${id}`, { resourceType, id });
}
function revisionConflict(planId: string, expectedUpdatedAt: string): VfsRepositoryError {
  return new VfsRepositoryError('VFS_CONFLICT',
    `CONFLICT(review_plan.updated_at): REVIEW_CONFLICT: review plan ${planId} changed after revision ${expectedUpdatedAt} was read`,
    { key: 'review_plan.updated_at' });
}

function toNumber(value: SqlValue | undefined): number {
  const number = typeof value === 'bigint' ? Number(value) : value;
  if (typeof number !== 'number') throw new VfsRepositoryError('VFS_STORAGE', 'Database error: Invalid column type');
  return number;
}
function optionalNumber(value: SqlValue | undefined): number | null {
  const number = typeof value === 'bigint' ? Number(value) : value;
  return typeof number === 'number' ? number : null;
}
function optionalText(value: SqlValue | undefined): string | null {
  return typeof value === 'string' ? value : null;
}

function statusFrom(value: string): ReviewPlanStatus {
  switch (value) {
    case 'new': case 'learning': case 'reviewing': case 'graduated': case 'suspended':
      return value;
    default: return 'new';
  }
}

function rowToPlan(row: Row): ReviewPlan {
  return {
    id: String(row.id),
    question_id: String(row.question_id),
    exam_id: String(row.exam_id),
    ease_factor: toNumber(row.ease_factor),
    interval_days: toNumber(row.interval_days),
    repetitions: toNumber(row.repetitions),
    next_review_date: String(row.next_review_date),
    last_review_date: optionalText(row.last_review_date),
    status: statusFrom(String(row.status)),
    total_reviews: toNumber(row.total_reviews),
    total_correct: toNumber(row.total_correct),
    consecutive_failures: toNumber(row.consecutive_failures),
    is_difficult: toNumber(row.is_difficult) !== 0,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

const FSRS_PHASES = new Set(['new', 'learning', 'review', 'relearning']);

function rowToFsrsState(row: Row): ReviewPlanFsrsState {
  const phase = optionalText(row.fsrs_phase);
  return {
    stability: optionalNumber(row.fsrs_stability),
    difficulty: optionalNumber(row.fsrs_difficulty),
    phase: phase !== null && FSRS_PHASES.has(phase) ? phase as ReviewPlanFsrsState['phase'] : null,
    learning_step: optionalNumber(row.fsrs_learning_step) ?? 0,
    lapses: optionalNumber(row.fsrs_lapses) ?? 0,
    due_at: optionalNumber(row.fsrs_due_at),
    last_review_at: optionalNumber(row.fsrs_last_review_at),
  };
}

function rowToHistory(row: Row): ReviewHistory {
  return {
    id: String(row.id),
    plan_id: String(row.plan_id),
    question_id: String(row.question_id),
    quality: toNumber(row.quality),
    passed: toNumber(row.passed) !== 0,
    ease_factor_before: toNumber(row.ease_factor_before),
    ease_factor_after: toNumber(row.ease_factor_after),
    interval_before: toNumber(row.interval_before),
    interval_after: toNumber(row.interval_after),
    repetitions_before: toNumber(row.repetitions_before),
    repetitions_after: toNumber(row.repetitions_after),
    reviewed_at: String(row.reviewed_at),
    user_answer: optionalText(row.user_answer),
    time_spent_seconds: optionalNumber(row.time_spent_seconds),
  };
}

function mapRows<T>(rows: readonly Row[], map: (row: Row) => T): T[] {
  const result: T[] = [];
  for (const row of rows) {
    try { result.push(map(row)); }
    catch (error) { logWarn('[VFS::ReviewPlanRepo] Row parse error (skipped):', error); }
  }
  return result;
}

function resumedStatus(plan: ReviewPlan): ReviewPlanStatus {
  if (plan.repetitions === 0) return 'new';
  if (plan.repetitions < 2) return 'learning';
  if (plan.interval_days >= 21 && plan.repetitions >= 3) return 'graduated';
  return 'reviewing';
}

export class ReviewPlanRepo implements ReviewPlanRepository {
  createPlan(conn: SqlExecutor, params: CreateReviewPlanParams): ReviewPlan {
    return databaseResult(() => {
      if (this.getPlanByQuestion(conn, params.question_id) !== null) {
        throw alreadyExists('review_plan', params.question_id);
      }
      const planId = `rp_${nanoid(10)}`;
      const now = utcNow();
      const today = todayLocal();
      const easeFactor = params.initial_ease_factor ?? DEFAULT_EASE_FACTOR;
      conn.run(`INSERT INTO review_plans (
          id, question_id, exam_id, ease_factor, interval_days, repetitions,
          next_review_date, last_review_date, status, total_reviews, total_correct,
          consecutive_failures, is_difficult, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, 0, 0, ?5, NULL, 'new', 0, 0, 0, 0, ?6, ?6)`,
      [planId, params.question_id, params.exam_id, easeFactor, today, now]);
      const plan = this.getPlan(conn, planId);
      if (plan === null) throw notFound('review_plan', planId);
      return plan;
    });
  }

  getPlan(conn: SqlExecutor, planId: string): ReviewPlan | null {
    return databaseResult(() => {
      const id = resolvePersistedIdAlias(conn, 'review_plans', planId);
      const row = conn.get<Row>(`SELECT ${PLAN_COLUMNS} FROM review_plans WHERE id = ?1`, [id]);
      return row === undefined ? null : rowToPlan(row);
    });
  }

  getPlanByQuestion(conn: SqlExecutor, questionId: string): ReviewPlan | null {
    return databaseResult(() => {
      const row = conn.get<Row>(`SELECT ${PLAN_COLUMNS} FROM review_plans WHERE question_id = ?1`,
        [questionId]);
      return row === undefined ? null : rowToPlan(row);
    });
  }

  listDueReviews(conn: SqlExecutor, filter: DueReviewsFilter): DueReviewsResult {
    return databaseResult(() => {
      const now = new Date();
      const today = todayLocal(now);
      const untilDate = filter.until_date ?? today;
      const untilMs = untilDate === today ? now.getTime() : endOfLocalDay(untilDate);
      const limit = filter.limit ?? 50;
      const offset = filter.offset ?? 0;

      // Only learning steps have minute precision. Date-based plans and old
      // client schedules still use the calendar date; future horizons include the full day.
      const conditions = [`CASE WHEN ${HAS_TIMED_DUE} AND ?2 IS NOT NULL
        THEN fsrs_due_at <= ?2 ELSE next_review_date <= ?1 END`];
      const params: (string | number | null)[] = [untilDate, untilMs];
      let paramIndex = 3;
      conditions.push("status != 'suspended'");

      if (filter.exam_id !== undefined && filter.exam_id !== null) {
        conditions.push(`exam_id = ?${paramIndex}`);
        params.push(filter.exam_id);
        paramIndex += 1;
      }
      if (filter.status !== undefined && filter.status !== null && filter.status.length > 0) {
        const placeholders = filter.status.map((_, index) => `?${paramIndex + index}`);
        conditions.push(`status IN (${placeholders.join(', ')})`);
        for (const status of filter.status) params.push(status);
        paramIndex += filter.status.length;
      }
      if (filter.difficult_only === true) conditions.push('is_difficult = 1');

      const whereClause = conditions.join(' AND ');
      const total = Number(conn.pluck<number>(
        `SELECT COUNT(*) FROM review_plans WHERE ${whereClause}`, params) ?? 0);

      const rows = conn.all<Row>(`
        SELECT ${PLAN_COLUMNS}
        FROM review_plans
        WHERE ${whereClause}
        ORDER BY next_review_date ASC, is_difficult DESC, consecutive_failures DESC
        LIMIT ?${paramIndex} OFFSET ?${paramIndex + 1}`,
      [...params, limit, offset]);
      return {
        plans: mapRows(rows, rowToPlan),
        total,
        has_more: offset + limit < total,
      };
    });
  }

  listPlansByExam(conn: SqlExecutor, examId: string, limit?: number | null,
    offset?: number | null): DueReviewsResult {
    return databaseResult(() => {
      const boundedLimit = limit ?? 100;
      const boundedOffset = offset ?? 0;
      const total = Number(conn.pluck<number>(
        'SELECT COUNT(*) FROM review_plans WHERE exam_id = ?1', [examId]) ?? 0);
      const rows = conn.all<Row>(`
        SELECT ${PLAN_COLUMNS}
        FROM review_plans
        WHERE exam_id = ?1
        ORDER BY next_review_date ASC
        LIMIT ?2 OFFSET ?3`, [examId, boundedLimit, boundedOffset]);
      return {
        plans: mapRows(rows, rowToPlan),
        total,
        has_more: boundedOffset + boundedLimit < total,
      };
    });
  }

  getFsrsStates(conn: SqlExecutor, planIds: readonly string[]): Map<string, ReviewPlanFsrsState> {
    return databaseResult(() => {
      const states = new Map<string, ReviewPlanFsrsState>();
      const unique = [...new Set(planIds)];
      // SQLite 绑定参数上限保守取 500 一批（listDueReviews 单页最多 500 行）。
      for (let start = 0; start < unique.length; start += 500) {
        const chunk = unique.slice(start, start + 500);
        const marks = chunk.map((_, index) => `?${index + 1}`).join(', ');
        const rows = conn.all<Row>(`SELECT id, fsrs_stability, fsrs_difficulty, fsrs_phase, fsrs_learning_step,
            fsrs_lapses, fsrs_due_at, fsrs_last_review_at
          FROM review_plans WHERE id IN (${marks}) AND ${CURRENT_FSRS}`, chunk);
        for (const row of rows) states.set(String(row.id), rowToFsrsState(row));
      }
      return states;
    });
  }

  updatePlan(conn: SqlExecutor, planId: string, params: UpdateReviewPlanParams): ReviewPlan {
    return databaseResult(() => {
      // Upgrade recovery can keep a visible plan for its history after the
      // wire ID has been deleted. A new score on this row would never sync.
      if (tableExists(conn, '__sync_v5_review_plan_members') && conn.get(`SELECT 1
        FROM __sync_v5_review_plan_members WHERE record_id=? AND fields_json IS NULL`, [planId])) {
        throw notFound('review_plan', planId);
      }
      const now = utcNow();
      const fsrs = params.fsrs;
      const affected = conn.run(`UPDATE review_plans SET
          ease_factor = ?1,
          interval_days = ?2,
          repetitions = ?3,
          next_review_date = ?4,
          last_review_date = ?5,
          status = ?6,
          total_reviews = ?7,
          total_correct = ?8,
          consecutive_failures = ?9,
          is_difficult = ?10,
          updated_at = ?11${fsrs === undefined ? '' : `,
          fsrs_stability = ?14,
          fsrs_difficulty = ?15,
          fsrs_phase = ?16,
          fsrs_learning_step = ?17,
          fsrs_lapses = ?18,
          fsrs_due_at = ?19,
          fsrs_last_review_at = ?20,
          fsrs_plan_revision = ?11`}
        WHERE id = ?12 AND updated_at = ?13`,
      [params.ease_factor, params.interval_days, params.repetitions,
        params.next_review_date, params.last_review_date, params.status,
        params.total_reviews, params.total_correct, params.consecutive_failures,
        params.is_difficult ? 1 : 0, now, planId, params.expected_updated_at,
        ...(fsrs === undefined ? [] : [fsrs.stability, fsrs.difficulty, fsrs.phase, fsrs.learning_step,
          fsrs.lapses, fsrs.due_at, fsrs.last_review_at])]).changes;
      if (affected === 0) throw revisionConflict(planId, params.expected_updated_at);
      const plan = this.getPlan(conn, planId);
      if (plan === null) throw notFound('review_plan', planId);
      return plan;
    });
  }

  suspendPlan(conn: SqlExecutor, planId: string): ReviewPlan {
    return databaseResult(() => {
      const now = utcNow();
      const affected = conn.run(
        `UPDATE review_plans SET status = 'suspended', updated_at = ?1,
          fsrs_plan_revision = CASE WHEN ${CURRENT_FSRS} THEN ?1 ELSE fsrs_plan_revision END WHERE id = ?2`,
        [now, planId]).changes;
      if (affected === 0) throw notFound('review_plan', planId);
      const plan = this.getPlan(conn, planId);
      if (plan === null) throw notFound('review_plan', planId);
      return plan;
    });
  }

  suspendPlanIfUnchanged(conn: SqlExecutor, planId: string, expectedUpdatedAt: string): ReviewPlan {
    return databaseResult(() => {
      const now = utcNow();
      const affected = conn.run(
        `UPDATE review_plans SET status = 'suspended', updated_at = ?1,
          fsrs_plan_revision = CASE WHEN ${CURRENT_FSRS} THEN ?1 ELSE fsrs_plan_revision END
          WHERE id = ?2 AND updated_at = ?3`,
        [now, planId, expectedUpdatedAt]).changes;
      if (affected === 0) throw revisionConflict(planId, expectedUpdatedAt);
      const plan = this.getPlan(conn, planId);
      if (plan === null) throw notFound('review_plan', planId);
      return plan;
    });
  }

  resumePlan(conn: SqlExecutor, planId: string): ReviewPlan {
    return databaseResult(() => {
      const plan = this.getPlan(conn, planId);
      if (plan === null) throw notFound('review_plan', planId);
      const now = utcNow();
      const today = todayLocal();
      const newStatus = resumedStatus(plan);
      conn.run(
        `UPDATE review_plans SET status = ?1, next_review_date = ?2, updated_at = ?3, fsrs_due_at = NULL,
          fsrs_plan_revision = CASE WHEN ${CURRENT_FSRS} THEN ?3 ELSE fsrs_plan_revision END WHERE id = ?4`,
        [newStatus, today, now, plan.id]);
      const updated = this.getPlan(conn, planId);
      if (updated === null) throw notFound('review_plan', planId);
      return updated;
    });
  }

  resumePlanIfUnchanged(conn: SqlExecutor, planId: string, expectedUpdatedAt: string): ReviewPlan {
    return databaseResult(() => {
      const plan = this.getPlan(conn, planId);
      if (plan === null) throw notFound('review_plan', planId);
      const now = utcNow();
      const today = todayLocal();
      const newStatus = resumedStatus(plan);
      const affected = conn.run(
        `UPDATE review_plans SET status = ?1, next_review_date = ?2, updated_at = ?3, fsrs_due_at = NULL,
          fsrs_plan_revision = CASE WHEN ${CURRENT_FSRS} THEN ?3 ELSE fsrs_plan_revision END
          WHERE id = ?4 AND updated_at = ?5`,
        [newStatus, today, now, plan.id, expectedUpdatedAt]).changes;
      if (affected === 0) throw revisionConflict(planId, expectedUpdatedAt);
      const updated = this.getPlan(conn, planId);
      if (updated === null) throw notFound('review_plan', planId);
      return updated;
    });
  }

  deletePlan(conn: SqlExecutor, planId: string): void {
    databaseResult(() => {
      const affected = conn.run('DELETE FROM review_plans WHERE id = ?1', [planId]).changes;
      if (affected === 0) throw notFound('review_plan', planId);
    });
  }

  deletePlanIfUnchanged(conn: SqlExecutor, planId: string, expectedUpdatedAt: string): void {
    databaseResult(() => {
      const affected = conn.run(
        'DELETE FROM review_plans WHERE id = ?1 AND updated_at = ?2', [planId, expectedUpdatedAt]).changes;
      if (affected === 0) throw revisionConflict(planId, expectedUpdatedAt);
    });
  }

  deletePlanByQuestion(conn: SqlExecutor, questionId: string): void {
    databaseResult(() => {
      conn.run('DELETE FROM review_plans WHERE question_id = ?1', [questionId]);
    });
  }

  recordHistory(conn: SqlExecutor, params: RecordReviewHistoryParams): ReviewHistory {
    return databaseResult(() => {
      const id = `rh_${nanoid(10)}`;
      const now = utcNow();
      conn.run(`INSERT INTO review_history (
          id, plan_id, question_id, quality, passed,
          ease_factor_before, ease_factor_after, interval_before, interval_after,
          repetitions_before, repetitions_after, reviewed_at, user_answer, time_spent_seconds
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
      [id, params.plan_id, params.question_id, params.quality, params.passed ? 1 : 0,
        params.ease_factor_before, params.ease_factor_after, params.interval_before,
        params.interval_after, params.repetitions_before, params.repetitions_after,
        now, params.user_answer ?? null, params.time_spent_seconds ?? null]);
      return {
        id,
        plan_id: params.plan_id,
        question_id: params.question_id,
        quality: params.quality,
        passed: params.passed,
        ease_factor_before: params.ease_factor_before,
        ease_factor_after: params.ease_factor_after,
        interval_before: params.interval_before,
        interval_after: params.interval_after,
        repetitions_before: params.repetitions_before,
        repetitions_after: params.repetitions_after,
        reviewed_at: now,
        user_answer: params.user_answer ?? null,
        time_spent_seconds: params.time_spent_seconds ?? null,
      };
    });
  }

  getHistory(conn: SqlExecutor, planId: string, limit?: number | null): ReviewHistory[] {
    return databaseResult(() => {
      const boundedLimit = limit ?? 100;
      const id = resolvePersistedIdAlias(conn, 'review_plans', planId);
      const rows = conn.all<Row>(`
        SELECT id, plan_id, question_id, quality, passed,
               ease_factor_before, ease_factor_after, interval_before, interval_after,
               repetitions_before, repetitions_after, reviewed_at, user_answer, time_spent_seconds
        FROM review_history
        WHERE plan_id = ?1
        ORDER BY reviewed_at DESC
        LIMIT ?2`, [id, boundedLimit]);
      return mapRows(rows, rowToHistory);
    });
  }

  getStats(conn: SqlExecutor, examId: string | null): ReviewStats {
    return databaseResult(() => {
      const instant = new Date();
      const today = todayLocal(instant);
      const startOfToday = new Date(instant);
      startOfToday.setHours(0, 0, 0, 0);
      const now = utcNow();
      const whereClause = examId === null ? '' : 'WHERE exam_id = ?4';
      const params = [today, instant.getTime(), startOfToday.getTime(), ...(examId === null ? [] : [examId])];
      const sql = `
        SELECT
            COUNT(*) as total_plans,
            SUM(CASE WHEN status = 'new' THEN 1 ELSE 0 END) as new_count,
            SUM(CASE WHEN status = 'learning' THEN 1 ELSE 0 END) as learning_count,
            SUM(CASE WHEN status = 'reviewing' THEN 1 ELSE 0 END) as reviewing_count,
            SUM(CASE WHEN status = 'graduated' THEN 1 ELSE 0 END) as graduated_count,
            SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END) as suspended_count,
            SUM(CASE WHEN status != 'suspended' AND (CASE WHEN ${HAS_TIMED_DUE}
              THEN fsrs_due_at <= ?2 ELSE next_review_date <= ?1 END) THEN 1 ELSE 0 END) as due_today,
            MIN(CASE WHEN status != 'suspended' AND ${HAS_TIMED_DUE} AND fsrs_due_at > ?2
              THEN fsrs_due_at END) as next_timed_due,
            SUM(CASE WHEN status != 'suspended' AND (CASE WHEN ${HAS_TIMED_DUE}
              THEN fsrs_due_at < ?3 ELSE next_review_date < ?1 END) THEN 1 ELSE 0 END) as overdue_count,
            SUM(CASE WHEN is_difficult = 1 THEN 1 ELSE 0 END) as difficult_count,
            SUM(total_reviews) as total_reviews,
            SUM(total_correct) as total_correct,
            AVG(ease_factor) as avg_ease_factor
        FROM review_plans
        ${whereClause}`;
      const row = conn.get<Row>(sql, params);
      if (row === undefined) throw new VfsRepositoryError('VFS_STORAGE', 'Database error: query returned no rows');
      const totalPlans = Number(row.total_plans ?? 0);
      const newCount = Number(row.new_count ?? 0);
      const learningCount = Number(row.learning_count ?? 0);
      const reviewingCount = Number(row.reviewing_count ?? 0);
      const graduatedCount = Number(row.graduated_count ?? 0);
      const suspendedCount = Number(row.suspended_count ?? 0);
      const dueToday = Number(row.due_today ?? 0);
      // WebUI can be hours away from the host's clock. Return the time
      // until the next learning step or local day boundary, not an alarm date.
      const nextMidnight = new Date(instant).setHours(24, 0, 0, 0);
      const nextStep = Number(row.next_timed_due ?? nextMidnight);
      const nextRefresh = Math.min(nextMidnight, nextStep) - instant.getTime();
      const overdueCount = Number(row.overdue_count ?? 0);
      const difficultCount = Number(row.difficult_count ?? 0);
      const totalReviews = Number(row.total_reviews ?? 0);
      const totalCorrect = Number(row.total_correct ?? 0);
      const avgEaseFactor = row.avg_ease_factor === null || row.avg_ease_factor === undefined
        ? 2.5 : Number(row.avg_ease_factor);
      return {
        exam_id: examId,
        total_plans: totalPlans,
        new_count: newCount,
        learning_count: learningCount,
        reviewing_count: reviewingCount,
        graduated_count: graduatedCount,
        suspended_count: suspendedCount,
        due_today: dueToday,
        ...(totalPlans > suspendedCount && nextRefresh > 0 ? { next_refresh_in_ms: nextRefresh } : {}),
        overdue_count: overdueCount,
        difficult_count: difficultCount,
        total_reviews: totalReviews,
        total_correct: totalCorrect,
        avg_correct_rate: totalReviews > 0 ? totalCorrect / totalReviews : 0,
        avg_ease_factor: avgEaseFactor,
        updated_at: now,
      };
    });
  }

  refreshStats(conn: SqlExecutor, examId: string | null): ReviewStats {
    return databaseResult(() => {
      const stats = this.getStats(conn, examId);
      conn.run(`INSERT INTO review_stats (
          exam_id, total_plans, new_count, learning_count, reviewing_count,
          graduated_count, suspended_count, due_today, overdue_count, difficult_count,
          total_reviews, total_correct, avg_correct_rate, avg_ease_factor, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
        ON CONFLICT(exam_id) DO UPDATE SET
          total_plans = excluded.total_plans,
          new_count = excluded.new_count,
          learning_count = excluded.learning_count,
          reviewing_count = excluded.reviewing_count,
          graduated_count = excluded.graduated_count,
          suspended_count = excluded.suspended_count,
          due_today = excluded.due_today,
          overdue_count = excluded.overdue_count,
          difficult_count = excluded.difficult_count,
          total_reviews = excluded.total_reviews,
          total_correct = excluded.total_correct,
          avg_correct_rate = excluded.avg_correct_rate,
          avg_ease_factor = excluded.avg_ease_factor,
          updated_at = excluded.updated_at`,
      [stats.exam_id, stats.total_plans, stats.new_count, stats.learning_count,
        stats.reviewing_count, stats.graduated_count, stats.suspended_count,
        stats.due_today, stats.overdue_count, stats.difficult_count,
        stats.total_reviews, stats.total_correct, stats.avg_correct_rate,
        stats.avg_ease_factor, stats.updated_at]);
      return stats;
    });
  }

  getCalendarData(conn: SqlExecutor, startDate: string | null, endDate: string | null,
    examId: string | null, timezone?: string): CalendarHeatmapData[] {
    return databaseResult(() => {
      // Desktop queries aggregate in SQLite. A remote browser may be in a
      // different zone, where even the UTC offset changes across the range.
      const clientDay = timezone && timezone !== Intl.DateTimeFormat().resolvedOptions().timeZone
        ? new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' })
        : null;
      const groupDate = clientDay
        ? "strftime('%Y-%m-%dT%H:%M:00Z', rh.reviewed_at)"
        : "DATE(rh.reviewed_at, 'localtime')";
      const conditions: string[] = [];
      const params: string[] = [];
      if (startDate !== null) {
        params.push(startDate);
        conditions.push(clientDay
          ? `DATE(rh.reviewed_at) >= DATE(?${params.length}, '-1 day')`
          : `${groupDate} >= ?${params.length}`);
      }
      if (endDate !== null) {
        params.push(endDate);
        conditions.push(clientDay
          ? `DATE(rh.reviewed_at) <= DATE(?${params.length}, '+1 day')`
          : `${groupDate} <= ?${params.length}`);
      }
      if (examId !== null) {
        params.push(examId);
        conditions.push(`rp.exam_id = ?${params.length}`);
      }
      const whereClause = conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`;
      const rows = conn.all<Row>(`
        SELECT
            ${groupDate} as review_date,
            COUNT(*) as total_count,
            SUM(CASE WHEN rh.passed = 1 THEN 1 ELSE 0 END) as passed_count,
            SUM(CASE WHEN rh.passed = 0 THEN 1 ELSE 0 END) as failed_count
        FROM review_history rh
        INNER JOIN review_plans rp ON rh.plan_id = rp.id
        ${whereClause}
        GROUP BY review_date
        ORDER BY review_date ASC`, params);
      const counts = mapRows(rows, row => ({
        date: String(row.review_date),
        count: Number(row.total_count ?? 0),
        passed: Number(row.passed_count ?? 0),
        failed: Number(row.failed_count ?? 0),
      }));
      if (!clientDay) return counts;

      // Include both UTC boundary days above, then trim by the actual client
      // calendar date. UTC minutes remain distinct across DST transitions.
      const byDate = new Map<string, CalendarHeatmapData>();
      for (const row of counts) {
        const date = clientDay.format(new Date(row.date));
        if ((startDate && date < startDate) || (endDate && date > endDate)) continue;
        const day = byDate.get(date) ?? { date, count: 0, passed: 0, failed: 0 };
        day.count += row.count;
        day.passed += row.passed;
        day.failed += row.failed;
        byDate.set(date, day);
      }
      return Array.from(byDate.values());
    });
  }
}
